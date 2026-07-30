'use strict';

/**
 * 数据库表结构与索引定义。
 *
 * 约定：
 * - 主键统一用 UUID 文本，便于对外暴露而不泄露自增序号。
 * - 布尔值以 INTEGER 0/1 存储（node:sqlite 不接受 JS 布尔绑定）。
 * - 时间戳统一为 ISO 8601 UTC 字符串，便于跨时区与直接排序。
 * - 全文索引写入的是 lib/search.js 切好的 bigram，因此不使用 FTS 触发器，
 *   由仓储层在写路径显式同步。
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  username_lower TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'reader' CHECK (role IN ('reader','author','moderator','admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','muted','banned')),
  bio TEXT NOT NULL DEFAULT '',
  session_version INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  ban_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_hash TEXT NOT NULL,
  session_version INTEGER NOT NULL,
  idle_expires_at TEXT NOT NULL,
  absolute_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(absolute_expires_at);

CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS novels (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pen_name TEXT NOT NULL DEFAULT '',
  synopsis TEXT NOT NULL DEFAULT '',
  category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  cover_filename TEXT NOT NULL DEFAULT '',
  serial_status TEXT NOT NULL DEFAULT 'serializing'
    CHECK (serial_status IN ('serializing','completed','paused')),
  review_status TEXT NOT NULL DEFAULT 'draft'
    CHECK (review_status IN ('draft','pending','approved','rejected','removed')),
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TEXT,
  featured INTEGER NOT NULL DEFAULT 0,
  word_count INTEGER NOT NULL DEFAULT 0,
  chapter_count INTEGER NOT NULL DEFAULT 0,
  view_count INTEGER NOT NULL DEFAULT 0,
  favorite_count INTEGER NOT NULL DEFAULT 0,
  comment_count INTEGER NOT NULL DEFAULT 0,
  rating_sum INTEGER NOT NULL DEFAULT 0,
  rating_count INTEGER NOT NULL DEFAULT 0,
  published_at TEXT,
  last_chapter_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_novels_author ON novels(author_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_novels_review ON novels(review_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_novels_category ON novels(category_id, review_status);
CREATE INDEX IF NOT EXISTS idx_novels_published ON novels(review_status, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_novels_hot ON novels(review_status, view_count DESC);
CREATE INDEX IF NOT EXISTS idx_novels_updated ON novels(review_status, last_chapter_at DESC);
CREATE INDEX IF NOT EXISTS idx_novels_featured ON novels(featured, review_status);

CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  name_lower TEXT NOT NULL UNIQUE,
  usage_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tags_usage ON tags(usage_count DESC);

CREATE TABLE IF NOT EXISTS novel_tags (
  novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (novel_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_novel_tags_tag ON novel_tags(tag_id);

CREATE TABLE IF NOT EXISTS chapters (
  id TEXT PRIMARY KEY,
  novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  volume_title TEXT NOT NULL DEFAULT '',
  index_no INTEGER NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  author_note TEXT NOT NULL DEFAULT '',
  word_count INTEGER NOT NULL DEFAULT 0,
  review_status TEXT NOT NULL DEFAULT 'draft'
    CHECK (review_status IN ('draft','pending','approved','rejected','removed')),
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TEXT,
  view_count INTEGER NOT NULL DEFAULT 0,
  comment_count INTEGER NOT NULL DEFAULT 0,
  published_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (novel_id, index_no)
);
CREATE INDEX IF NOT EXISTS idx_chapters_novel ON chapters(novel_id, index_no);
CREATE INDEX IF NOT EXISTS idx_chapters_review ON chapters(review_status, created_at DESC);

CREATE TABLE IF NOT EXISTS bookshelf (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, novel_id)
);
CREATE INDEX IF NOT EXISTS idx_bookshelf_novel ON bookshelf(novel_id);
CREATE INDEX IF NOT EXISTS idx_bookshelf_user_time ON bookshelf(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS reading_progress (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  chapter_index INTEGER NOT NULL DEFAULT 1,
  percent INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, novel_id)
);
CREATE INDEX IF NOT EXISTS idx_progress_user_time ON reading_progress(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS ratings (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  score INTEGER NOT NULL CHECK (score BETWEEN 1 AND 5),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, novel_id)
);
CREATE INDEX IF NOT EXISTS idx_ratings_novel ON ratings(novel_id);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  chapter_id TEXT REFERENCES chapters(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'published'
    CHECK (status IN ('published','pending','hidden','removed')),
  flagged_words TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comments_novel ON comments(novel_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_chapter ON comments(chapter_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_user ON comments(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_status ON comments(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments(parent_id);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('novel','chapter','comment','user')),
  target_id TEXT NOT NULL,
  reporter_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','rejected')),
  handled_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  handled_at TEXT,
  handle_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reports_target ON reports(target_type, target_id);

CREATE TABLE IF NOT EXISTS sensitive_words (
  id TEXT PRIMARY KEY,
  word TEXT NOT NULL UNIQUE,
  action TEXT NOT NULL DEFAULT 'review' CHECK (action IN ('block','review','mask')),
  label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  read_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(user_id, read_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log(actor_id, created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS novel_stats_daily (
  novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (novel_id, day)
);
CREATE INDEX IF NOT EXISTS idx_stats_day ON novel_stats_daily(day);

CREATE VIRTUAL TABLE IF NOT EXISTS novel_search USING fts5(
  novel_id UNINDEXED,
  title,
  author,
  synopsis,
  tags,
  tokenize = 'unicode61 remove_diacritics 0'
);

CREATE VIRTUAL TABLE IF NOT EXISTS chapter_search USING fts5(
  chapter_id UNINDEXED,
  novel_id UNINDEXED,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 0'
);
`;

const DEFAULT_CATEGORIES = [
  { name: '玄幻奇幻', slug: 'fantasy', description: '异世大陆、东方玄幻、王朝争霸' },
  { name: '武侠仙侠', slug: 'wuxia', description: '传统武侠、修真文明、幻想修仙' },
  { name: '都市现实', slug: 'urban', description: '都市生活、商战职场、现实百态' },
  { name: '科幻未来', slug: 'sci-fi', description: '星际文明、未来世界、时空穿梭' },
  { name: '悬疑推理', slug: 'mystery', description: '侦探破案、诡秘悬疑、惊悚冒险' },
  { name: '历史军事', slug: 'history', description: '架空历史、秦汉三国、战争烽火' },
  { name: '游戏竞技', slug: 'game', description: '电子竞技、虚拟网游、体育热血' },
  { name: '轻小说', slug: 'light-novel', description: '日常幻想、校园青春、轻松治愈' }
];

module.exports = { SCHEMA, DEFAULT_CATEGORIES };
