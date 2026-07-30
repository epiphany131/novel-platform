'use strict';

const { uuid, nowIso } = require('../util');

module.exports = function createNotifications({ db }) {
  function push({ userId, type, title, body = '', link = '' }) {
    const id = uuid();
    db.prepare(`
      INSERT INTO notifications (id, user_id, type, title, body, link, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, userId, type, title, body, link, nowIso());
    return id;
  }

  function list(userId, { unreadOnly = false, limit = 20, offset = 0 } = {}) {
    const where = ['user_id = ?'];
    const params = [userId];
    if (unreadOnly) where.push('read_at IS NULL');
    const clause = `WHERE ${where.join(' AND ')}`;
    const total = Number(db.prepare(`SELECT COUNT(*) AS total FROM notifications ${clause}`).get(...params).total);
    const items = db.prepare(`SELECT * FROM notifications ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return { items, total };
  }

  function countUnread(userId) {
    return Number(db.prepare(
      'SELECT COUNT(*) AS total FROM notifications WHERE user_id = ? AND read_at IS NULL'
    ).get(userId).total);
  }

  function markRead(userId, id) {
    return db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL')
      .run(nowIso(), id, userId).changes > 0;
  }

  /** 仅当通知属于该用户时返回，用于把越权访问和「已读」区分开。 */
  function findOwned(userId, id) {
    return db.prepare('SELECT id FROM notifications WHERE id = ? AND user_id = ?').get(id, userId) || null;
  }

  function markAllRead(userId) {
    return db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
      .run(nowIso(), userId).changes;
  }

  function remove(userId, id) {
    return db.prepare('DELETE FROM notifications WHERE id = ? AND user_id = ?').run(id, userId).changes > 0;
  }

  return { push, list, countUnread, markRead, markAllRead, remove, findOwned };
};
