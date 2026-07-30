'use strict';

const { uuid, nowIso } = require('../util');

module.exports = function createTags({ db, transaction }) {
  function findByName(name) {
    return db.prepare('SELECT * FROM tags WHERE name_lower = ?').get(String(name).toLowerCase()) || null;
  }

  function ensure(name) {
    const existing = findByName(name);
    if (existing) return existing;
    const id = uuid();
    db.prepare('INSERT INTO tags (id, name, name_lower, usage_count, created_at) VALUES (?, ?, ?, 0, ?)')
      .run(id, name, String(name).toLowerCase(), nowIso());
    return db.prepare('SELECT * FROM tags WHERE id = ?').get(id);
  }

  function forNovel(novelId) {
    return db.prepare(`
      SELECT t.id, t.name FROM novel_tags nt
      JOIN tags t ON t.id = nt.tag_id
      WHERE nt.novel_id = ? ORDER BY t.name
    `).all(novelId);
  }

  /** 批量取多本小说的标签，避免详情列表 N+1 查询。 */
  function forNovels(novelIds) {
    if (!Array.isArray(novelIds) || novelIds.length === 0) return new Map();
    const placeholders = novelIds.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT nt.novel_id, t.name FROM novel_tags nt
      JOIN tags t ON t.id = nt.tag_id
      WHERE nt.novel_id IN (${placeholders}) ORDER BY t.name
    `).all(...novelIds);
    const map = new Map();
    for (const row of rows) {
      if (!map.has(row.novel_id)) map.set(row.novel_id, []);
      map.get(row.novel_id).push(row.name);
    }
    return map;
  }

  /** 全量替换某本小说的标签，并维护 usage_count。 */
  function setForNovel(novelId, names = []) {
    return transaction(() => {
      const previous = db.prepare('SELECT tag_id FROM novel_tags WHERE novel_id = ?').all(novelId)
        .map((row) => row.tag_id);
      db.prepare('DELETE FROM novel_tags WHERE novel_id = ?').run(novelId);

      const link = db.prepare('INSERT OR IGNORE INTO novel_tags (novel_id, tag_id) VALUES (?, ?)');
      const nextIds = [];
      for (const name of names) {
        const tag = ensure(name);
        link.run(novelId, tag.id);
        nextIds.push(tag.id);
      }

      const affected = new Set([...previous, ...nextIds]);
      const recount = db.prepare(
        'UPDATE tags SET usage_count = (SELECT COUNT(*) FROM novel_tags WHERE tag_id = ?) WHERE id = ?'
      );
      for (const tagId of affected) recount.run(tagId, tagId);
      db.prepare('DELETE FROM tags WHERE usage_count = 0').run();
      return forNovel(novelId);
    });
  }

  /** 热门标签：只统计已过审小说的使用量。 */
  function popular(limit = 30) {
    return db.prepare(`
      SELECT t.id, t.name, COUNT(nt.novel_id) AS novel_count
      FROM tags t
      JOIN novel_tags nt ON nt.tag_id = t.id
      JOIN novels n ON n.id = nt.novel_id AND n.review_status = 'approved'
      GROUP BY t.id
      HAVING novel_count > 0
      ORDER BY novel_count DESC, t.name
      LIMIT ?
    `).all(limit);
  }

  return { ensure, findByName, forNovel, forNovels, setForNovel, popular };
};
