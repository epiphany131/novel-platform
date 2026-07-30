'use strict';

const { nowIso } = require('../util');

module.exports = function createSessions({ db }) {
  /**
   * 按令牌摘要取会话，同时校验三重条件：
   * 未空闲过期、未绝对过期、session_version 与用户当前值一致。
   */
  function findByHash(tokenHash, timestamp = nowIso()) {
    return db.prepare(`
      SELECT s.token_hash, s.user_id, s.csrf_hash, s.idle_expires_at, s.absolute_expires_at,
             u.username, u.display_name, u.role, u.status, u.must_change_password
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
        AND s.idle_expires_at > ?
        AND s.absolute_expires_at > ?
        AND s.session_version = u.session_version
    `).get(tokenHash, timestamp, timestamp) || null;
  }

  function create({ tokenHash, userId, csrfHash, sessionVersion, idleExpiresAt, absoluteExpiresAt }) {
    db.prepare(`
      INSERT INTO sessions (token_hash, user_id, csrf_hash, session_version,
        idle_expires_at, absolute_expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(tokenHash, userId, csrfHash, sessionVersion, idleExpiresAt, absoluteExpiresAt, nowIso());
    // 每个账号最多保留 20 个会话，防止长期登录导致会话表无界增长。
    db.prepare(`
      DELETE FROM sessions WHERE user_id = ? AND token_hash NOT IN (
        SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 20
      )
    `).run(userId, userId);
  }

  /** 刷新空闲过期时间，但不能越过绝对过期上限。 */
  function touch(tokenHash, idleExpiresAt) {
    db.prepare(`
      UPDATE sessions SET idle_expires_at = MIN(?, absolute_expires_at) WHERE token_hash = ?
    `).run(idleExpiresAt, tokenHash);
  }

  function remove(tokenHash) {
    return db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash).changes > 0;
  }

  function removeAllForUser(userId, exceptHash = null) {
    if (exceptHash) {
      return db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?')
        .run(userId, exceptHash).changes;
    }
    return db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId).changes;
  }

  function purgeExpired(timestamp = nowIso()) {
    return db.prepare('DELETE FROM sessions WHERE absolute_expires_at <= ? OR idle_expires_at <= ?')
      .run(timestamp, timestamp).changes;
  }

  function countForUser(userId) {
    return Number(db.prepare('SELECT COUNT(*) AS total FROM sessions WHERE user_id = ?').get(userId).total);
  }

  return { findByHash, create, touch, delete: remove, removeAllForUser, purgeExpired, countForUser };
};
