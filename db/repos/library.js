'use strict';

/** 书架、阅读进度、评分——读者侧的个人数据。 */

const { nowIso } = require('../util');

module.exports = function createLibrary({ db, transaction }) {
  const NOVEL_COLUMNS = `
    n.id, n.slug, n.title, n.synopsis, n.cover_filename, n.serial_status, n.chapter_count,
    n.word_count, n.view_count, n.favorite_count, n.rating_sum, n.rating_count, n.last_chapter_at,
    u.username AS author_username, u.display_name AS author_display_name,
    c.name AS category_name, c.slug AS category_slug,
    CASE WHEN n.rating_count > 0 THEN ROUND(CAST(n.rating_sum AS REAL) / n.rating_count, 2) ELSE 0 END AS rating_avg
  `;

  /* ---------- 书架 ---------- */

  function isFavorite(userId, novelId) {
    return Boolean(db.prepare('SELECT 1 FROM bookshelf WHERE user_id = ? AND novel_id = ?').get(userId, novelId));
  }

  function addFavorite(userId, novelId) {
    return transaction(() => {
      const result = db.prepare(
        'INSERT OR IGNORE INTO bookshelf (user_id, novel_id, created_at) VALUES (?, ?, ?)'
      ).run(userId, novelId, nowIso());
      if (result.changes > 0) {
        db.prepare('UPDATE novels SET favorite_count = favorite_count + 1 WHERE id = ?').run(novelId);
      }
      return result.changes > 0;
    });
  }

  function removeFavorite(userId, novelId) {
    return transaction(() => {
      const result = db.prepare('DELETE FROM bookshelf WHERE user_id = ? AND novel_id = ?').run(userId, novelId);
      if (result.changes > 0) {
        db.prepare('UPDATE novels SET favorite_count = MAX(0, favorite_count - 1) WHERE id = ?').run(novelId);
      }
      return result.changes > 0;
    });
  }

  /**
   * 书架列表，附带阅读进度与「有无未读更新」标记。
   * has_update 的判断：小说最新章节时间晚于用户上次阅读时间。
   */
  function listShelf(userId, { limit = 24, offset = 0, sort = 'recent' } = {}) {
    const order = sort === 'update'
      ? 'n.last_chapter_at DESC'
      : sort === 'title' ? 'n.title' : 'b.created_at DESC';
    const total = Number(db.prepare(`
      SELECT COUNT(*) AS total FROM bookshelf b
      JOIN novels n ON n.id = b.novel_id
      WHERE b.user_id = ? AND n.review_status = 'approved'
    `).get(userId).total);
    const items = db.prepare(`
      SELECT ${NOVEL_COLUMNS}, b.created_at AS favorited_at,
             p.chapter_id AS progress_chapter_id, p.chapter_index AS progress_chapter_index,
             p.percent AS progress_percent, p.updated_at AS progress_updated_at,
             CASE WHEN n.last_chapter_at IS NOT NULL
                       AND (p.updated_at IS NULL OR n.last_chapter_at > p.updated_at)
                  THEN 1 ELSE 0 END AS has_update
      FROM bookshelf b
      JOIN novels n ON n.id = b.novel_id
      JOIN users u ON u.id = n.author_id
      LEFT JOIN categories c ON c.id = n.category_id
      LEFT JOIN reading_progress p ON p.user_id = b.user_id AND p.novel_id = b.novel_id
      WHERE b.user_id = ? AND n.review_status = 'approved'
      ORDER BY ${order} LIMIT ? OFFSET ?
    `).all(userId, limit, offset);
    return { items, total };
  }

  /* ---------- 阅读进度 ---------- */

  function saveProgress(userId, { novelId, chapterId, chapterIndex, percent }) {
    db.prepare(`
      INSERT INTO reading_progress (user_id, novel_id, chapter_id, chapter_index, percent, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, novel_id) DO UPDATE SET
        chapter_id = excluded.chapter_id,
        chapter_index = excluded.chapter_index,
        percent = excluded.percent,
        updated_at = excluded.updated_at
    `).run(userId, novelId, chapterId, chapterIndex, percent, nowIso());
    return getProgress(userId, novelId);
  }

  function getProgress(userId, novelId) {
    return db.prepare(`
      SELECT p.*, c.title AS chapter_title FROM reading_progress p
      LEFT JOIN chapters c ON c.id = p.chapter_id
      WHERE p.user_id = ? AND p.novel_id = ?
    `).get(userId, novelId) || null;
  }

  /** 最近在读，用于个人中心与首页「继续阅读」。 */
  function recentlyRead(userId, limit = 8) {
    return db.prepare(`
      SELECT ${NOVEL_COLUMNS}, p.chapter_id AS progress_chapter_id, p.chapter_index AS progress_chapter_index,
             p.percent AS progress_percent, p.updated_at AS progress_updated_at,
             ch.title AS progress_chapter_title
      FROM reading_progress p
      JOIN novels n ON n.id = p.novel_id
      JOIN users u ON u.id = n.author_id
      LEFT JOIN categories c ON c.id = n.category_id
      LEFT JOIN chapters ch ON ch.id = p.chapter_id
      WHERE p.user_id = ? AND n.review_status = 'approved'
      ORDER BY p.updated_at DESC LIMIT ?
    `).all(userId, limit);
  }

  function clearProgress(userId, novelId) {
    return db.prepare('DELETE FROM reading_progress WHERE user_id = ? AND novel_id = ?')
      .run(userId, novelId).changes > 0;
  }

  /* ---------- 评分 ---------- */

  function getRating(userId, novelId) {
    return db.prepare('SELECT * FROM ratings WHERE user_id = ? AND novel_id = ?').get(userId, novelId) || null;
  }

  function rate(userId, novelId, score) {
    return transaction(() => {
      const timestamp = nowIso();
      db.prepare(`
        INSERT INTO ratings (user_id, novel_id, score, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id, novel_id) DO UPDATE SET score = excluded.score, updated_at = excluded.updated_at
      `).run(userId, novelId, score, timestamp, timestamp);
      db.prepare(`
        UPDATE novels SET
          rating_sum = (SELECT COALESCE(SUM(score), 0) FROM ratings WHERE novel_id = ?),
          rating_count = (SELECT COUNT(*) FROM ratings WHERE novel_id = ?)
        WHERE id = ?
      `).run(novelId, novelId, novelId);
      return getRating(userId, novelId);
    });
  }

  function unrate(userId, novelId) {
    return transaction(() => {
      const removed = db.prepare('DELETE FROM ratings WHERE user_id = ? AND novel_id = ?')
        .run(userId, novelId).changes > 0;
      if (removed) {
        db.prepare(`
          UPDATE novels SET
            rating_sum = (SELECT COALESCE(SUM(score), 0) FROM ratings WHERE novel_id = ?),
            rating_count = (SELECT COUNT(*) FROM ratings WHERE novel_id = ?)
          WHERE id = ?
        `).run(novelId, novelId, novelId);
      }
      return removed;
    });
  }

  /** 评分分布，用于详情页星级柱状图。 */
  function ratingBreakdown(novelId) {
    const rows = db.prepare(
      'SELECT score, COUNT(*) AS total FROM ratings WHERE novel_id = ? GROUP BY score'
    ).all(novelId);
    const breakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const row of rows) breakdown[row.score] = Number(row.total);
    return breakdown;
  }

  return {
    isFavorite, addFavorite, removeFavorite, listShelf,
    saveProgress, getProgress, recentlyRead, clearProgress,
    getRating, rate, unrate, ratingBreakdown
  };
};
