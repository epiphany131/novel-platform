'use strict';

const { nowIso } = require('../util');

/** 设置表的通用 KV 读写；站点设置的主逻辑在 db/index.js 与 lib/settings.js。 */
module.exports = function createSettingsRepo({ db }) {
  function get(key) {
    const row = db.prepare('SELECT value, updated_at FROM settings WHERE key = ?').get(key);
    return row || null;
  }

  function getJson(key, fallback = null) {
    const row = get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return fallback; }
  }

  function set(key, value) {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, serialized, nowIso());
    return getJson(key);
  }

  function remove(key) {
    return db.prepare('DELETE FROM settings WHERE key = ?').run(key).changes > 0;
  }

  return { get, getJson, set, remove };
};
