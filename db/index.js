'use strict';

/**
 * 数据库入口：打开连接、建表、装配各仓储模块。
 *
 * node:sqlite 是同步 API，SQLite 在单进程内已足够快；
 * 写操作用 WAL + busy_timeout 应对并发。
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { SCHEMA, DEFAULT_CATEGORIES } = require('./schema');
const { hashPassword, getDefaultAdminCredentials } = require('../lib/password');
const { normalizeSettings } = require('../lib/settings');
const { DEFAULT_WORDS } = require('../lib/moderation');
const { uuid, nowIso, bool, int } = require('./util');

const createUsers = require('./repos/users');
const createSessions = require('./repos/sessions');
const createCategories = require('./repos/categories');
const createTags = require('./repos/tags');
const createNovels = require('./repos/novels');
const createChapters = require('./repos/chapters');
const createLibrary = require('./repos/library');
const createComments = require('./repos/comments');
const createReports = require('./repos/reports');
const createNotifications = require('./repos/notifications');
const createAudit = require('./repos/audit');
const createSettingsRepo = require('./repos/settings');
const createStats = require('./repos/stats');

const SETTINGS_KEY = 'site';

class Database {
  constructor(options = {}) {
    const opts = typeof options === 'string' ? { dbPath: options } : options;
    this.env = opts.env || process.env;
    const configured = opts.dbPath || this.env.DB_PATH || path.join(__dirname, '..', 'data', 'novel.db');
    this.dbPath = configured === ':memory:' ? configured : path.resolve(configured);
    this.db = null;
    this.settingsCache = null;
  }

  async init() {
    if (this.db) return this;
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA foreign_keys=ON;');
    this.db.exec('PRAGMA busy_timeout=8000;');
    this.db.exec('PRAGMA synchronous=NORMAL;');
    if (this.dbPath !== ':memory:') this.db.exec('PRAGMA journal_mode=WAL;');
    this.db.exec(SCHEMA);

    const ctx = {
      db: this.db,
      transaction: (fn) => this.transaction(fn),
      getSettings: () => this.getSettings()
    };

    this.users = createUsers(ctx);
    this.sessions = createSessions(ctx);
    this.categories = createCategories(ctx);
    this.tags = createTags(ctx);
    this.novels = createNovels(ctx);
    this.chapters = createChapters(ctx);
    this.library = createLibrary(ctx);
    this.comments = createComments(ctx);
    this.reports = createReports(ctx);
    this.notifications = createNotifications(ctx);
    this.audit = createAudit(ctx);
    this.settings = createSettingsRepo(ctx);
    this.stats = createStats(ctx);

    this.seedCategories();
    this.seedSensitiveWords();
    this.loadSettings();
    await this.ensureAdmin();
    this.sessions.purgeExpired(nowIso());
    return this;
  }

  /** 包一层事务；嵌套调用直接执行，由最外层负责提交。 */
  transaction(fn) {
    if (this.inTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.inTransaction = true;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 回滚失败时保留原始错误 */ }
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  seedCategories() {
    const existing = this.db.prepare('SELECT COUNT(*) AS total FROM categories').get();
    if (Number(existing.total) > 0) return;
    const insert = this.db.prepare(
      'INSERT INTO categories (id, name, slug, description, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    const timestamp = nowIso();
    this.transaction(() => {
      DEFAULT_CATEGORIES.forEach((category, index) => {
        insert.run(uuid(), category.name, category.slug, category.description, index, timestamp);
      });
    });
  }

  seedSensitiveWords() {
    const migration = 'default_sensitive_words_v1';
    if (this.db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(migration)) return;
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO sensitive_words (id, word, action, label, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    const timestamp = nowIso();
    this.transaction(() => {
      for (const entry of DEFAULT_WORDS) {
        insert.run(uuid(), entry.word, entry.action, entry.label || '', timestamp);
      }
      this.db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)')
        .run(migration, timestamp);
    });
  }

  loadSettings() {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTINGS_KEY);
    let stored = {};
    if (row?.value) {
      try { stored = JSON.parse(row.value); } catch { stored = {}; }
    }
    this.settingsCache = normalizeSettings(stored, this.env);
    if (!row) this.saveSettings(this.settingsCache);
    return this.settingsCache;
  }

  getSettings() {
    if (!this.settingsCache) this.loadSettings();
    return this.settingsCache;
  }

  saveSettings(next) {
    const normalized = normalizeSettings(next, this.env);
    this.db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(SETTINGS_KEY, JSON.stringify(normalized), nowIso());
    this.settingsCache = normalized;
    return normalized;
  }

  /** 首次启动时创建管理员；已存在则不动。 */
  async ensureAdmin() {
    const existing = this.db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
    if (existing) return this.users.findById(existing.id);
    const { username, password } = getDefaultAdminCredentials(this.env);
    const created = await this.users.create({
      username,
      password,
      role: 'admin',
      displayName: username,
      mustChangePassword: false
    });
    return created;
  }

  /** 敏感词库；供 app 启动与后台改动后重建过滤器。 */
  listSensitiveWords() {
    return this.db.prepare('SELECT id, word, action, label FROM sensitive_words ORDER BY created_at DESC').all();
  }

  addSensitiveWord({ word, action = 'review', label = '' }) {
    const id = uuid();
    this.db.prepare(
      'INSERT INTO sensitive_words (id, word, action, label, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(id, word, action, label, nowIso());
    return { id, word, action, label };
  }

  deleteSensitiveWord(id) {
    return this.db.prepare('DELETE FROM sensitive_words WHERE id = ?').run(id).changes > 0;
  }

  /** 运行期维护任务：清理过期会话与孤立通知。 */
  maintenance() {
    const timestamp = nowIso();
    const sessions = this.sessions.purgeExpired(timestamp);
    const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const notifications = this.db.prepare(
      'DELETE FROM notifications WHERE read_at IS NOT NULL AND created_at < ?'
    ).run(cutoff).changes;
    const audits = this.db.prepare('DELETE FROM audit_log WHERE created_at < ?')
      .run(new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString()).changes;
    return { sessions, notifications, audits };
  }

  /** 站点总览统计，用于后台首页。 */
  overview() {
    const one = (sql, ...params) => Number(this.db.prepare(sql).get(...params)?.value || 0);
    return {
      users: one('SELECT COUNT(*) AS value FROM users'),
      authors: one("SELECT COUNT(DISTINCT author_id) AS value FROM novels WHERE review_status = 'approved'"),
      novels: one("SELECT COUNT(*) AS value FROM novels WHERE review_status = 'approved'"),
      pendingNovels: one("SELECT COUNT(*) AS value FROM novels WHERE review_status = 'pending'"),
      chapters: one("SELECT COUNT(*) AS value FROM chapters WHERE review_status = 'approved'"),
      pendingChapters: one("SELECT COUNT(*) AS value FROM chapters WHERE review_status = 'pending'"),
      words: one("SELECT COALESCE(SUM(word_count), 0) AS value FROM novels WHERE review_status = 'approved'"),
      comments: one("SELECT COUNT(*) AS value FROM comments WHERE status = 'published'"),
      pendingComments: one("SELECT COUNT(*) AS value FROM comments WHERE status = 'pending'"),
      openReports: one("SELECT COUNT(*) AS value FROM reports WHERE status = 'open'"),
      views: one('SELECT COALESCE(SUM(view_count), 0) AS value FROM novels'),
      viewsToday: one('SELECT COALESCE(SUM(views), 0) AS value FROM novel_stats_daily WHERE day = ?', nowIso().slice(0, 10))
    };
  }

  close() {
    if (!this.db) return;
    try { this.db.close(); } catch { /* 关闭失败无需处理 */ }
    this.db = null;
  }
}

module.exports = Database;
module.exports.helpers = { uuid, nowIso, bool, int };
