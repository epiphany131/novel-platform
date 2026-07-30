'use strict';

const { uuid, nowIso, nullable } = require('../util');

module.exports = function createReports({ db }) {
  const SELECT = `
    SELECT r.*, u.username AS reporter_username, h.username AS handler_username
    FROM reports r
    LEFT JOIN users u ON u.id = r.reporter_id
    LEFT JOIN users h ON h.id = r.handled_by
  `;

  function findById(id) {
    if (typeof id !== 'string' || !id) return null;
    return db.prepare(`${SELECT} WHERE r.id = ?`).get(id) || null;
  }

  function create({ targetType, targetId, reporterId = null, reason, detail = '' }) {
    const id = uuid();
    db.prepare(`
      INSERT INTO reports (id, target_type, target_id, reporter_id, reason, detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, targetType, targetId, nullable(reporterId), reason, detail, nowIso());
    return findById(id);
  }

  /** 同一用户对同一目标 24 小时内只允许举报一次。 */
  function hasRecent(reporterId, targetType, targetId) {
    if (!reporterId) return false;
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    return Boolean(db.prepare(`
      SELECT 1 FROM reports
      WHERE reporter_id = ? AND target_type = ? AND target_id = ? AND created_at > ?
    `).get(reporterId, targetType, targetId, since));
  }

  function resolve(id, { status, handlerId, note = '' }) {
    db.prepare(`
      UPDATE reports SET status = ?, handled_by = ?, handled_at = ?, handle_note = ? WHERE id = ?
    `).run(status, nullable(handlerId), nowIso(), note, id);
    return findById(id);
  }

  function list({ status = 'open', targetType, limit = 20, offset = 0 } = {}) {
    const where = [];
    const params = [];
    if (status) { where.push('r.status = ?'); params.push(status); }
    if (targetType) { where.push('r.target_type = ?'); params.push(targetType); }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(db.prepare(`SELECT COUNT(*) AS total FROM reports r ${clause}`).get(...params).total);
    const items = db.prepare(`${SELECT} ${clause} ORDER BY r.created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return { items, total };
  }

  /**
   * 补齐举报目标的展示信息，避免前端为每条举报再发一次请求。
   */
  function describeTarget(report) {
    switch (report.target_type) {
      case 'novel': {
        const row = db.prepare('SELECT title, slug, review_status FROM novels WHERE id = ?').get(report.target_id);
        return row ? { title: row.title, link: `/novel/${row.slug}`, status: row.review_status } : null;
      }
      case 'chapter': {
        const row = db.prepare(`
          SELECT c.title, c.index_no, c.review_status, n.slug FROM chapters c
          JOIN novels n ON n.id = c.novel_id WHERE c.id = ?
        `).get(report.target_id);
        return row ? { title: row.title, link: `/read/${row.slug}/${row.index_no}`, status: row.review_status } : null;
      }
      case 'comment': {
        const row = db.prepare(`
          SELECT cm.content, cm.status, n.slug FROM comments cm
          JOIN novels n ON n.id = cm.novel_id WHERE cm.id = ?
        `).get(report.target_id);
        return row
          ? { title: row.content.slice(0, 60), link: `/novel/${row.slug}#comments`, status: row.status }
          : null;
      }
      case 'user': {
        const row = db.prepare('SELECT username, status FROM users WHERE id = ?').get(report.target_id);
        return row ? { title: row.username, link: `/author/${encodeURIComponent(row.username)}`, status: row.status } : null;
      }
      default:
        return null;
    }
  }

  function countOpen() {
    return Number(db.prepare("SELECT COUNT(*) AS total FROM reports WHERE status = 'open'").get().total);
  }

  return { findById, create, hasRecent, resolve, list, describeTarget, countOpen };
};
