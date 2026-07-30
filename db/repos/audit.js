'use strict';

const { uuid, nowIso, nullable } = require('../util');

module.exports = function createAudit({ db }) {
  /**
   * 记录一条管理操作。detail 存 JSON 字符串，读取侧自行解析。
   * 审计写入失败不应影响主流程，因此调用点包了 try/catch。
   */
  function record({ actorId = null, actorName = '', action, targetType = '', targetId = '', detail = '', ip = '' }) {
    const id = uuid();
    const serialized = typeof detail === 'string' ? detail : JSON.stringify(detail);
    db.prepare(`
      INSERT INTO audit_log (id, actor_id, actor_name, action, target_type, target_id, detail, ip, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, nullable(actorId), actorName, action, targetType, targetId,
      serialized.slice(0, 2000), ip.slice(0, 64), nowIso());
    return id;
  }

  function list({ action, actorId, targetId, limit = 50, offset = 0 } = {}) {
    const where = [];
    const params = [];
    if (action) { where.push('action = ?'); params.push(action); }
    if (actorId) { where.push('actor_id = ?'); params.push(actorId); }
    if (targetId) { where.push('target_id = ?'); params.push(targetId); }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(db.prepare(`SELECT COUNT(*) AS total FROM audit_log ${clause}`).get(...params).total);
    const items = db.prepare(`SELECT * FROM audit_log ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return { items, total };
  }

  return { record, list };
};
