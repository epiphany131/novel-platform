'use strict';

const { indexText, buildMatchExpression } = require('../../lib/search');
const { uuid, nowIso, int, nullable } = require('../util');

const SORTS = {
  latest: 'n.published_at DESC, n.created_at DESC',
  updated: 'n.last_chapter_at DESC, n.updated_at DESC',
  hot: 'n.view_count DESC, n.favorite_count DESC',
  favorite: 'n.favorite_count DESC, n.view_count DESC',
  rating: '(CASE WHEN n.rating_count >= 3 THEN CAST(n.rating_sum AS REAL) / n.rating_count ELSE 0 END) DESC, n.rating_count DESC',
  words: 'n.word_count DESC'
};

module.exports = function createNovels({ db, transaction }) {
  const SELECT = `
    SELECT n.*, u.username AS author_username, u.display_name AS author_display_name,
           c.name AS category_name, c.slug AS category_slug,
           CASE WHEN n.rating_count > 0 THEN ROUND(CAST(n.rating_sum AS REAL) / n.rating_count, 2) ELSE 0 END AS rating_avg
    FROM novels n
    JOIN users u ON u.id = n.author_id
    LEFT JOIN categories c ON c.id = n.category_id
  `;

  function findById(id) {
    if (typeof id !== 'string' || !id) return null;
    return db.prepare(`${SELECT} WHERE n.id = ?`).get(id) || null;
  }

  function findBySlug(slug) {
    if (typeof slug !== 'string' || !slug) return null;
    return db.prepare(`${SELECT} WHERE n.slug = ?`).get(slug) || null;
  }

  /** slug 冲突时追加 -2、-3…… */
  function uniqueSlug(base) {
    let candidate = base;
    let index = 2;
    while (db.prepare('SELECT 1 FROM novels WHERE slug = ?').get(candidate)) {
      candidate = `${base}-${index}`;
      index += 1;
      if (index > 500) return `${base}-${uuid().slice(0, 8)}`;
    }
    return candidate;
  }

  /** 同步 FTS 索引：先删后插，因为 bigram 由应用层生成。 */
  function reindex(novel, tagNames = []) {
    db.prepare('DELETE FROM novel_search WHERE novel_id = ?').run(novel.id);
    if (novel.review_status !== 'approved') return;
    db.prepare(`
      INSERT INTO novel_search (novel_id, title, author, synopsis, tags)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      novel.id,
      indexText(novel.title),
      indexText(novel.pen_name || novel.author_display_name || '', novel.author_username || ''),
      indexText(novel.synopsis),
      indexText(tagNames.join(' '))
    );
  }

  function create({ title, slug, authorId, penName = '', synopsis = '', categoryId = null, reviewStatus = 'draft' }) {
    const timestamp = nowIso();
    const id = uuid();
    db.prepare(`
      INSERT INTO novels (id, slug, title, author_id, pen_name, synopsis, category_id,
        review_status, published_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, uniqueSlug(slug), title, authorId, penName, synopsis, nullable(categoryId), reviewStatus,
      reviewStatus === 'approved' ? timestamp : null, timestamp, timestamp);
    return findById(id);
  }

  function update(id, patch = {}) {
    const map = {
      title: 'title', synopsis: 'synopsis', penName: 'pen_name', categoryId: 'category_id',
      serialStatus: 'serial_status', coverFilename: 'cover_filename'
    };
    const fields = [];
    const params = { id, updated_at: nowIso() };
    for (const [key, column] of Object.entries(map)) {
      if (patch[key] === undefined) continue;
      fields.push(`${column} = :${column}`);
      params[column] = nullable(patch[key]);
    }
    if (fields.length === 0) return findById(id);
    db.prepare(`UPDATE novels SET ${fields.join(', ')}, updated_at = :updated_at WHERE id = :id`).run(params);
    return findById(id);
  }

  function setReviewStatus(id, status, { note = '', reviewerId = null } = {}) {
    const timestamp = nowIso();
    const publishedAt = status === 'approved'
      ? db.prepare('SELECT published_at FROM novels WHERE id = ?').get(id)?.published_at || timestamp
      : null;
    db.prepare(`
      UPDATE novels SET review_status = ?, review_note = ?, reviewed_by = ?, reviewed_at = ?,
        published_at = CASE WHEN ? = 'approved' THEN ? ELSE published_at END, updated_at = ?
      WHERE id = ?
    `).run(status, note, nullable(reviewerId), timestamp, status, publishedAt, timestamp, id);
    return findById(id);
  }

  function setFeatured(id, featured) {
    db.prepare('UPDATE novels SET featured = ?, updated_at = ? WHERE id = ?').run(int(featured), nowIso(), id);
    return findById(id);
  }

  function remove(id) {
    return transaction(() => {
      const tagIds = db.prepare('SELECT tag_id FROM novel_tags WHERE novel_id = ?').all(id)
        .map((row) => row.tag_id);
      db.prepare('DELETE FROM novel_search WHERE novel_id = ?').run(id);
      db.prepare('DELETE FROM chapter_search WHERE novel_id = ?').run(id);
      /*
       * reports.target_id 是裸 TEXT，没有外键可级联。内容删掉后残留的举报
       * 在审核队列里目标显示为空——既看不出举报的是什么，也无从处理，
       * 因此把作品、其章节、其评论的举报一并清掉。
       */
      db.prepare("DELETE FROM reports WHERE target_type = 'novel' AND target_id = ?").run(id);
      db.prepare(`
        DELETE FROM reports WHERE target_type = 'chapter'
          AND target_id IN (SELECT id FROM chapters WHERE novel_id = ?)
      `).run(id);
      db.prepare(`
        DELETE FROM reports WHERE target_type = 'comment'
          AND target_id IN (SELECT id FROM comments WHERE novel_id = ?)
      `).run(id);
      const removed = db.prepare('DELETE FROM novels WHERE id = ?').run(id).changes > 0;
      const recount = db.prepare(`
        UPDATE tags SET usage_count = (SELECT COUNT(*) FROM novel_tags WHERE tag_id = ?) WHERE id = ?
      `);
      for (const tagId of tagIds) recount.run(tagId, tagId);
      db.prepare('DELETE FROM tags WHERE usage_count = 0').run();
      return removed;
    });
  }

  /** 从章节表重算字数与章节数，避免增量累加漂移。 */
  function recountChapters(id) {
    const stats = db.prepare(`
      SELECT COUNT(*) AS chapters, COALESCE(SUM(word_count), 0) AS words, MAX(published_at) AS last_at
      FROM chapters WHERE novel_id = ? AND review_status = 'approved'
    `).get(id);
    db.prepare(`
      UPDATE novels SET chapter_count = ?, word_count = ?, last_chapter_at = ?, updated_at = ? WHERE id = ?
    `).run(Number(stats.chapters), Number(stats.words), nullable(stats.last_at), nowIso(), id);
    return findById(id);
  }

  function recountFavorites(id) {
    db.prepare(
      'UPDATE novels SET favorite_count = (SELECT COUNT(*) FROM bookshelf WHERE novel_id = ?) WHERE id = ?'
    ).run(id, id);
  }

  function recountComments(id) {
    db.prepare(`
      UPDATE novels SET comment_count =
        (SELECT COUNT(*) FROM comments WHERE novel_id = ? AND status = 'published') WHERE id = ?
    `).run(id, id);
  }

  function recountRatings(id) {
    db.prepare(`
      UPDATE novels SET
        rating_sum = (SELECT COALESCE(SUM(score), 0) FROM ratings WHERE novel_id = ?),
        rating_count = (SELECT COUNT(*) FROM ratings WHERE novel_id = ?)
      WHERE id = ?
    `).run(id, id, id);
  }

  function incrementViews(id, amount = 1) {
    db.prepare('UPDATE novels SET view_count = view_count + ? WHERE id = ?').run(amount, id);
  }

  /**
   * 书库列表。
   * @param {{ status?: string, categoryId?: string, tag?: string, serialStatus?: string,
   *           authorId?: string, featured?: boolean, minWords?: number, sort?: string,
   *           limit: number, offset: number }} filter
   */
  function list(filter = {}) {
    const where = [];
    const params = [];
    const status = filter.status === undefined ? 'approved' : filter.status;
    if (status) { where.push('n.review_status = ?'); params.push(status); }
    if (Array.isArray(filter.statusIn) && filter.statusIn.length > 0) {
      where.push(`n.review_status IN (${filter.statusIn.map(() => '?').join(', ')})`);
      params.push(...filter.statusIn);
    }
    if (filter.categoryId) { where.push('n.category_id = ?'); params.push(filter.categoryId); }
    if (filter.serialStatus) { where.push('n.serial_status = ?'); params.push(filter.serialStatus); }
    if (filter.authorId) { where.push('n.author_id = ?'); params.push(filter.authorId); }
    if (filter.featured) where.push('n.featured = 1');
    if (Number.isSafeInteger(filter.minWords) && filter.minWords > 0) {
      where.push('n.word_count >= ?');
      params.push(filter.minWords);
    }
    if (filter.tag) {
      where.push('EXISTS (SELECT 1 FROM novel_tags nt JOIN tags t ON t.id = nt.tag_id WHERE nt.novel_id = n.id AND t.name_lower = ?)');
      params.push(String(filter.tag).toLowerCase());
    }
    if (filter.keyword) {
      const pattern = `%${String(filter.keyword).toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
      where.push("(LOWER(n.title) LIKE ? ESCAPE '\\' OR LOWER(u.username) LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern);
    }

    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const order = SORTS[filter.sort] || SORTS.updated;
    const total = Number(db.prepare(`
      SELECT COUNT(*) AS total FROM novels n JOIN users u ON u.id = n.author_id ${clause}
    `).get(...params).total);
    const items = db.prepare(`${SELECT} ${clause} ORDER BY ${order}, n.id LIMIT ? OFFSET ?`)
      .all(...params, filter.limit ?? 20, filter.offset ?? 0);
    return { items, total };
  }

  /**
   * 全文检索小说。bm25 权重：标题 > 标签 > 作者 > 简介。
   */
  function search(query, { limit = 20, offset = 0, categoryId = null } = {}) {
    const match = buildMatchExpression(query);
    if (!match.ok) return { ok: false, error: match.error };

    const extra = categoryId ? 'AND n.category_id = ?' : '';
    const params = [match.expression];
    if (categoryId) params.push(categoryId);

    const total = Number(db.prepare(`
      SELECT COUNT(*) AS total FROM novel_search s
      JOIN novels n ON n.id = s.novel_id AND n.review_status = 'approved'
      WHERE novel_search MATCH ? ${extra}
    `).get(...params).total);

    const items = db.prepare(`
      SELECT n.*, u.username AS author_username, u.display_name AS author_display_name,
             c.name AS category_name, c.slug AS category_slug,
             CASE WHEN n.rating_count > 0 THEN ROUND(CAST(n.rating_sum AS REAL) / n.rating_count, 2) ELSE 0 END AS rating_avg,
             bm25(novel_search, 8.0, 3.0, 1.0, 4.0) AS score
      FROM novel_search s
      JOIN novels n ON n.id = s.novel_id AND n.review_status = 'approved'
      JOIN users u ON u.id = n.author_id
      LEFT JOIN categories c ON c.id = n.category_id
      WHERE novel_search MATCH ? ${extra}
      ORDER BY score, n.view_count DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    return { ok: true, items, total, terms: match.terms };
  }

  /** 同分类下的相近作品，用于详情页推荐。 */
  function related(novel, limit = 6) {
    if (!novel.category_id) {
      return db.prepare(`${SELECT} WHERE n.review_status = 'approved' AND n.id != ?
        ORDER BY n.view_count DESC LIMIT ?`).all(novel.id, limit);
    }
    return db.prepare(`${SELECT}
      WHERE n.review_status = 'approved' AND n.id != ? AND n.category_id = ?
      ORDER BY n.view_count DESC, n.favorite_count DESC LIMIT ?
    `).all(novel.id, novel.category_id, limit);
  }

  /** 榜单：按维度取前 N，首页用。 */
  function ranking(sort, limit = 10) {
    const order = SORTS[sort] || SORTS.hot;
    return db.prepare(`${SELECT} WHERE n.review_status = 'approved' ORDER BY ${order}, n.id LIMIT ?`).all(limit);
  }

  function reindexByAuthor(authorId) {
    const rows = db.prepare(`${SELECT} WHERE n.author_id = ? AND n.review_status = 'approved'`).all(authorId);
    for (const novel of rows) {
      const tags = db.prepare(`
        SELECT t.name FROM novel_tags nt JOIN tags t ON t.id = nt.tag_id
        WHERE nt.novel_id = ? ORDER BY t.name
      `).all(novel.id).map((row) => row.name);
      reindex(novel, tags);
    }
    return rows.length;
  }

  function countByAuthor(authorId) {
    return db.prepare(`
      SELECT review_status, COUNT(*) AS total FROM novels WHERE author_id = ? GROUP BY review_status
    `).all(authorId).reduce((acc, row) => {
      acc[row.review_status] = Number(row.total);
      return acc;
    }, {});
  }

  return {
    findById, findBySlug, uniqueSlug, create, update, setReviewStatus, setFeatured, remove,
    recountChapters, recountFavorites, recountComments, recountRatings, incrementViews,
    list, search, related, ranking, reindex, reindexByAuthor, countByAuthor, SORTS
  };
};
