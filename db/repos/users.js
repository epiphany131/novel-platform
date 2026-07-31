'use strict';

const { hashPassword } = require('../../lib/password');
const { uuid, nowIso, int, nullable } = require('../util');

const ROLE_RANK = { reader: 0, author: 1, moderator: 2, admin: 3 };

module.exports = function createUsers({ db, transaction }) {
  /*
   * novel_count 只算已过审作品：它会出现在公开作者页上，
   * 把草稿与已下架的也算进去，既和作者页实际列出的作品数矛盾，
   * 也泄露了作者手上有多少未发布的稿子。
   * 后台要看全量，另给一列 novel_total。
   */
  const SELECT = `
    SELECT u.*,
      (SELECT COUNT(*) FROM novels n WHERE n.author_id = u.id AND n.review_status = 'approved') AS novel_count,
      (SELECT COUNT(*) FROM novels n WHERE n.author_id = u.id) AS novel_total,
      (SELECT COUNT(*) FROM comments c WHERE c.user_id = u.id AND c.status = 'published') AS comment_count
    FROM users u
  `;

  function findById(id) {
    if (typeof id !== 'string' || !id) return null;
    return db.prepare(`${SELECT} WHERE u.id = ?`).get(id) || null;
  }

  function findByUsername(username) {
    if (typeof username !== 'string' || !username) return null;
    return db.prepare(`${SELECT} WHERE u.username_lower = ?`).get(username.toLowerCase()) || null;
  }

  function usernameTaken(username) {
    return Boolean(db.prepare('SELECT 1 FROM users WHERE username_lower = ?').get(username.toLowerCase()));
  }

  async function create({ username, password, role = 'reader', displayName = '', email = '', bio = '', mustChangePassword = false }) {
    const passwordHash = await hashPassword(password);
    const timestamp = nowIso();
    const user = {
      id: uuid(),
      username,
      username_lower: username.toLowerCase(),
      display_name: displayName || username,
      email,
      password_hash: passwordHash,
      role: role in ROLE_RANK ? role : 'reader',
      status: 'active',
      bio,
      session_version: 1,
      must_change_password: int(mustChangePassword),
      ban_reason: '',
      created_at: timestamp,
      updated_at: timestamp,
      last_login_at: null
    };
    db.prepare(`
      INSERT INTO users (id, username, username_lower, display_name, email, password_hash, role, status,
        bio, session_version, must_change_password, ban_reason, created_at, updated_at, last_login_at)
      VALUES (:id, :username, :username_lower, :display_name, :email, :password_hash, :role, :status,
        :bio, :session_version, :must_change_password, :ban_reason, :created_at, :updated_at, :last_login_at)
    `).run(user);
    return findById(user.id);
  }

  function updateProfile(id, { username, displayName, email, bio }) {
    const fields = [];
    const params = { id, updated_at: nowIso() };
    // 用户名与昵称同步：改用户名时显示名强制跟随，保证全站落款统一。
    if (username !== undefined) {
      fields.push('username = :username', 'username_lower = :username_lower', 'display_name = :username');
      params.username = username;
      params.username_lower = username.toLowerCase();
    }
    if (displayName !== undefined) { fields.push('display_name = :display_name'); params.display_name = displayName; }
    if (email !== undefined) { fields.push('email = :email'); params.email = email; }
    if (bio !== undefined) { fields.push('bio = :bio'); params.bio = bio; }
    if (fields.length === 0) return findById(id);
    db.prepare(`UPDATE users SET ${fields.join(', ')}, updated_at = :updated_at WHERE id = :id`).run(params);
    return findById(id);
  }

  /** 改密：递增 session_version 让所有旧会话失效，并清空现有会话。 */
  async function changePassword(id, newPassword) {
    const passwordHash = await hashPassword(newPassword);
    return transaction(() => {
      const changed = db.prepare(`
        UPDATE users SET password_hash = ?, session_version = session_version + 1,
          must_change_password = 0, updated_at = ? WHERE id = ?
      `).run(passwordHash, nowIso(), id).changes;
      if (changed === 0) return null;
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      return findById(id);
    });
  }

  /** 登录时若散列参数过旧则透明升级，不改 session_version。 */
  function updatePasswordHash(id, passwordHash) {
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(passwordHash, nowIso(), id);
  }

  function markLogin(id) {
    db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), id);
  }

  function setRole(id, role) {
    if (!(role in ROLE_RANK)) return null;
    return transaction(() => {
      // 降级会影响权限判断，作废现有会话强制重新登录。
      db.prepare('UPDATE users SET role = ?, session_version = session_version + 1, updated_at = ? WHERE id = ?')
        .run(role, nowIso(), id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      return findById(id);
    });
  }

  function setStatus(id, status, reason = '') {
    if (!['active', 'muted', 'banned'].includes(status)) return null;
    return transaction(() => {
      db.prepare('UPDATE users SET status = ?, ban_reason = ?, updated_at = ? WHERE id = ?')
        .run(status, reason, nowIso(), id);
      if (status === 'banned') db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      return findById(id);
    });
  }

  function remove(id) {
    return transaction(() => {
      if (!findById(id)) return false;

      const affectedNovelIds = new Set([
        ...db.prepare('SELECT novel_id FROM bookshelf WHERE user_id = ?').all(id).map((row) => row.novel_id),
        ...db.prepare('SELECT novel_id FROM ratings WHERE user_id = ?').all(id).map((row) => row.novel_id),
        ...db.prepare('SELECT novel_id FROM comments WHERE user_id = ?').all(id).map((row) => row.novel_id)
      ]);
      const affectedChapterIds = new Set(
        db.prepare('SELECT chapter_id FROM comments WHERE user_id = ? AND chapter_id IS NOT NULL').all(id)
          .map((row) => row.chapter_id)
      );
      const authoredNovelIds = db.prepare('SELECT id FROM novels WHERE author_id = ?').all(id).map((row) => row.id);
      const affectedTagIds = authoredNovelIds.length
        ? db.prepare(`
          SELECT DISTINCT tag_id FROM novel_tags
          WHERE novel_id IN (${authoredNovelIds.map(() => '?').join(',')})
        `).all(...authoredNovelIds).map((row) => row.tag_id)
        : [];

      if (authoredNovelIds.length) {
        db.prepare(`DELETE FROM novel_search WHERE novel_id IN (${authoredNovelIds.map(() => '?').join(',')})`).run(...authoredNovelIds);
        db.prepare(`DELETE FROM chapter_search WHERE novel_id IN (${authoredNovelIds.map(() => '?').join(',')})`).run(...authoredNovelIds);
        db.prepare(`
          DELETE FROM reports WHERE target_type = 'novel'
            AND target_id IN (${authoredNovelIds.map(() => '?').join(',')})
        `).run(...authoredNovelIds);
        db.prepare(`
          DELETE FROM reports WHERE target_type = 'chapter'
            AND target_id IN (SELECT id FROM chapters WHERE novel_id IN (${authoredNovelIds.map(() => '?').join(',')}))
        `).run(...authoredNovelIds);
        db.prepare(`
          DELETE FROM reports WHERE target_type = 'comment'
            AND target_id IN (SELECT id FROM comments WHERE novel_id IN (${authoredNovelIds.map(() => '?').join(',')}))
        `).run(...authoredNovelIds);
      }

      const removed = db.prepare('DELETE FROM users WHERE id = ?').run(id).changes > 0;
      if (!removed) return false;

      const recountNovel = db.prepare(`
        UPDATE novels SET
          favorite_count = (SELECT COUNT(*) FROM bookshelf WHERE novel_id = ?),
          rating_sum = (SELECT COALESCE(SUM(score), 0) FROM ratings WHERE novel_id = ?),
          rating_count = (SELECT COUNT(*) FROM ratings WHERE novel_id = ?),
          comment_count = (SELECT COUNT(*) FROM comments WHERE novel_id = ? AND status = 'published')
        WHERE id = ?
      `);
      for (const novelId of affectedNovelIds) recountNovel.run(novelId, novelId, novelId, novelId, novelId);
      const recountChapter = db.prepare(`
        UPDATE chapters SET comment_count =
          (SELECT COUNT(*) FROM comments WHERE chapter_id = ? AND status = 'published') WHERE id = ?
      `);
      for (const chapterId of affectedChapterIds) recountChapter.run(chapterId, chapterId);
      const recountTag = db.prepare(`
        UPDATE tags SET usage_count = (SELECT COUNT(*) FROM novel_tags WHERE tag_id = ?) WHERE id = ?
      `);
      for (const tagId of affectedTagIds) recountTag.run(tagId, tagId);
      db.prepare('DELETE FROM tags WHERE usage_count = 0').run();
      return true;
    });
  }

  function countAdmins() {
    return Number(db.prepare("SELECT COUNT(*) AS total FROM users WHERE role = 'admin'").get().total);
  }

  /**
   * 后台用户列表。
   * @param {{ role?: string, status?: string, keyword?: string, limit: number, offset: number }} filter
   */
  function list({ role, status, keyword, limit = 20, offset = 0 } = {}) {
    const where = [];
    const params = [];
    if (role && role in ROLE_RANK) { where.push('u.role = ?'); params.push(role); }
    if (status) { where.push('u.status = ?'); params.push(status); }
    if (keyword) {
      // 必须显式声明 ESCAPE，否则 SQLite 会把反斜杠当普通字符，
      // 含下划线的用户名会被通配符吞掉而搜不到。
      where.push(`(u.username_lower LIKE ? ESCAPE '\\' OR LOWER(u.display_name) LIKE ? ESCAPE '\\' OR LOWER(u.email) LIKE ? ESCAPE '\\')`);
      const pattern = `%${keyword.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
      params.push(pattern, pattern, pattern);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(db.prepare(`SELECT COUNT(*) AS total FROM users u ${clause}`).get(...params).total);
    const items = db.prepare(`${SELECT} ${clause} ORDER BY u.created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return { items, total };
  }

  /** 公开作者页：只统计已通过审核的作品。 */
  function publicAuthor(username) {
    const user = findByUsername(username);
    if (!user || user.status === 'banned') return null;
    const stats = db.prepare(`
      SELECT COUNT(*) AS novels, COALESCE(SUM(word_count), 0) AS words,
             COALESCE(SUM(view_count), 0) AS views, COALESCE(SUM(favorite_count), 0) AS favorites
      FROM novels WHERE author_id = ? AND review_status = 'approved'
    `).get(user.id);
    return { user, stats };
  }

  return {
    findById, findByUsername, usernameTaken, create, updateProfile, changePassword,
    updatePasswordHash, markLogin, setRole, setStatus, remove, countAdmins, list, publicAuthor,
    ROLE_RANK
  };
};
