'use strict';

const { uuid, nowIso, nullable } = require('../util');

module.exports = function createComments({ db, transaction }) {
  const SELECT = `
    SELECT cm.id, cm.novel_id, cm.chapter_id, cm.user_id, cm.parent_id, cm.content, cm.status,
           cm.flagged_words, cm.created_at, cm.updated_at,
           u.username, u.display_name, u.role AS user_role,
           n.title AS novel_title, n.slug AS novel_slug,
           ch.title AS chapter_title, ch.index_no AS chapter_index
    FROM comments cm
    JOIN users u ON u.id = cm.user_id
    JOIN novels n ON n.id = cm.novel_id
    LEFT JOIN chapters ch ON ch.id = cm.chapter_id
  `;

  function findById(id) {
    if (typeof id !== 'string' || !id) return null;
    return db.prepare(`${SELECT} WHERE cm.id = ?`).get(id) || null;
  }

  function create({ novelId, chapterId = null, userId, parentId = null, content, status = 'published', flaggedWords = '' }) {
    const timestamp = nowIso();
    const id = uuid();
    return transaction(() => {
      db.prepare(`
        INSERT INTO comments (id, novel_id, chapter_id, user_id, parent_id, content, status,
          flagged_words, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, novelId, nullable(chapterId), userId, nullable(parentId), content, status, flaggedWords, timestamp, timestamp);
      if (status === 'published') syncCounts(novelId, chapterId);
      return findById(id);
    });
  }

  function syncCounts(novelId, chapterId) {
    db.prepare(`
      UPDATE novels SET comment_count =
        (SELECT COUNT(*) FROM comments WHERE novel_id = ? AND status = 'published') WHERE id = ?
    `).run(novelId, novelId);
    if (chapterId) {
      db.prepare(`
        UPDATE chapters SET comment_count =
          (SELECT COUNT(*) FROM comments WHERE chapter_id = ? AND status = 'published') WHERE id = ?
      `).run(chapterId, chapterId);
    }
  }

  function setStatus(id, status) {
    return transaction(() => {
      const comment = findById(id);
      if (!comment) return null;
      db.prepare('UPDATE comments SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), id);
      syncCounts(comment.novel_id, comment.chapter_id);
      return findById(id);
    });
  }

  function remove(id) {
    return transaction(() => {
      const comment = findById(id);
      if (!comment) return false;
      // 回复随 parent_id 级联删除，指向它们的举报没有外键，得自己清。
      db.prepare(`
        DELETE FROM reports WHERE target_type = 'comment'
          AND (target_id = ? OR target_id IN (SELECT id FROM comments WHERE parent_id = ?))
      `).run(id, id);
      const removed = db.prepare('DELETE FROM comments WHERE id = ?').run(id).changes > 0;
      if (removed) syncCounts(comment.novel_id, comment.chapter_id);
      return removed;
    });
  }

  /**
   * 列出评论。顶层评论分页，回复一次性取回并挂到父节点下（两层结构）。
   */
  function listThread({ novelId, chapterId = null, viewerId = null, isModerator = false, limit = 20, offset = 0 }) {
    const where = ['cm.novel_id = ?', 'cm.parent_id IS NULL'];
    const params = [novelId];
    if (chapterId === null) where.push('cm.chapter_id IS NULL');
    else { where.push('cm.chapter_id = ?'); params.push(chapterId); }
    where.push(visibilityClause(viewerId, isModerator, params));

    const clause = `WHERE ${where.join(' AND ')}`;
    const total = Number(db.prepare(`
      SELECT COUNT(*) AS total FROM comments cm ${clause}
    `).get(...params).total);
    const roots = db.prepare(`${SELECT} ${clause} ORDER BY cm.created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);

    if (roots.length === 0) return { items: [], total };

    const rootIds = roots.map((row) => row.id);
    const replyParams = [...rootIds];
    const replyVisibility = visibilityClause(viewerId, isModerator, replyParams);
    const replies = db.prepare(`
      ${SELECT} WHERE cm.parent_id IN (${rootIds.map(() => '?').join(', ')}) AND ${replyVisibility}
      ORDER BY cm.created_at
    `).all(...replyParams);

    const grouped = new Map();
    for (const reply of replies) {
      if (!grouped.has(reply.parent_id)) grouped.set(reply.parent_id, []);
      grouped.get(reply.parent_id).push(reply);
    }
    return {
      items: roots.map((root) => ({ ...root, replies: grouped.get(root.id) || [] })),
      total
    };
  }

  /**
   * 可见性：管理员看全部；作者本人能看到自己待审/被隐藏的评论；
   * 其他人只看已发布的。参数会被 push 进 params 数组。
   */
  function visibilityClause(viewerId, isModerator, params) {
    if (isModerator) return "cm.status IN ('published','pending','hidden')";
    if (viewerId) {
      params.push(viewerId);
      return "(cm.status = 'published' OR (cm.user_id = ? AND cm.status IN ('pending','hidden')))";
    }
    return "cm.status = 'published'";
  }

  /** 审核队列 / 后台列表。 */
  function list({ status, novelId, userId, limit = 20, offset = 0 } = {}) {
    const where = [];
    const params = [];
    if (status) { where.push('cm.status = ?'); params.push(status); }
    if (novelId) { where.push('cm.novel_id = ?'); params.push(novelId); }
    if (userId) { where.push('cm.user_id = ?'); params.push(userId); }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(db.prepare(`SELECT COUNT(*) AS total FROM comments cm ${clause}`).get(...params).total);
    const items = db.prepare(`${SELECT} ${clause} ORDER BY cm.created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return { items, total };
  }

  /** 作者收到的最新评论，用于创作中心提醒。 */
  function forAuthor(authorId, { limit = 20, offset = 0 } = {}) {
    const total = Number(db.prepare(`
      SELECT COUNT(*) AS total FROM comments cm
      JOIN novels n ON n.id = cm.novel_id
      WHERE n.author_id = ? AND cm.status = 'published' AND cm.user_id != ?
    `).get(authorId, authorId).total);
    const items = db.prepare(`
      ${SELECT} WHERE n.author_id = ? AND cm.status = 'published' AND cm.user_id != ?
      ORDER BY cm.created_at DESC LIMIT ? OFFSET ?
    `).all(authorId, authorId, limit, offset);
    return { items, total };
  }

  function countRecentByUser(userId, sinceIso) {
    return Number(db.prepare(
      'SELECT COUNT(*) AS total FROM comments WHERE user_id = ? AND created_at > ?'
    ).get(userId, sinceIso).total);
  }

  return { findById, create, setStatus, remove, listThread, list, forAuthor, countRecentByUser };
};
