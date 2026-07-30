'use strict';

const { today } = require('../util');

/** 日粒度浏览统计，供作者与后台看趋势。 */
module.exports = function createStats({ db }) {
  function recordView(novelId, day = today()) {
    db.prepare(`
      INSERT INTO novel_stats_daily (novel_id, day, views) VALUES (?, ?, 1)
      ON CONFLICT(novel_id, day) DO UPDATE SET views = views + 1
    `).run(novelId, day);
  }

  /** 某本小说最近 N 天的浏览曲线，缺失的日期补 0。 */
  function novelTrend(novelId, days = 30) {
    const since = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const rows = db.prepare(
      'SELECT day, views FROM novel_stats_daily WHERE novel_id = ? AND day >= ? ORDER BY day'
    ).all(novelId, since);
    return fillGaps(rows, days);
  }

  /** 作者全部作品的合计曲线。 */
  function authorTrend(authorId, days = 30) {
    const since = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const rows = db.prepare(`
      SELECT s.day, SUM(s.views) AS views FROM novel_stats_daily s
      JOIN novels n ON n.id = s.novel_id
      WHERE n.author_id = ? AND s.day >= ?
      GROUP BY s.day ORDER BY s.day
    `).all(authorId, since);
    return fillGaps(rows, days);
  }

  function siteTrend(days = 30) {
    const since = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const rows = db.prepare(
      'SELECT day, SUM(views) AS views FROM novel_stats_daily WHERE day >= ? GROUP BY day ORDER BY day'
    ).all(since);
    return fillGaps(rows, days);
  }

  function fillGaps(rows, days) {
    const map = new Map(rows.map((row) => [row.day, Number(row.views)]));
    const series = [];
    for (let offset = days - 1; offset >= 0; offset -= 1) {
      const day = new Date(Date.now() - offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      series.push({ day, views: map.get(day) || 0 });
    }
    return series;
  }

  /** 作者维度汇总，创作中心首页用。 */
  function authorSummary(authorId) {
    const row = db.prepare(`
      SELECT COUNT(*) AS novels,
             COALESCE(SUM(word_count), 0) AS words,
             COALESCE(SUM(chapter_count), 0) AS chapters,
             COALESCE(SUM(view_count), 0) AS views,
             COALESCE(SUM(favorite_count), 0) AS favorites,
             COALESCE(SUM(comment_count), 0) AS comments
      FROM novels WHERE author_id = ?
    `).get(authorId);
    const pending = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM novels WHERE author_id = ? AND review_status = 'pending') AS novels,
        (SELECT COUNT(*) FROM chapters c JOIN novels n ON n.id = c.novel_id
          WHERE n.author_id = ? AND c.review_status = 'pending') AS chapters
    `).get(authorId, authorId);
    return {
      novels: Number(row.novels),
      words: Number(row.words),
      chapters: Number(row.chapters),
      views: Number(row.views),
      favorites: Number(row.favorites),
      comments: Number(row.comments),
      pendingNovels: Number(pending.novels),
      pendingChapters: Number(pending.chapters)
    };
  }

  return { recordView, novelTrend, authorTrend, siteTrend, authorSummary };
};
