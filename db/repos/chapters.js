'use strict';

const { indexText, buildMatchExpression, highlight } = require('../../lib/search');
const { uuid, nowIso, nullable } = require('../util');

module.exports = function createChapters({ db, transaction }) {
  const LIST_COLUMNS = `
    id, novel_id, volume_title, index_no, title, word_count, review_status, review_note,
    view_count, comment_count, published_at, created_at, updated_at
  `;

  function findById(id) {
    if (typeof id !== 'string' || !id) return null;
    return db.prepare('SELECT * FROM chapters WHERE id = ?').get(id) || null;
  }

  function findByIndex(novelId, indexNo) {
    return db.prepare('SELECT * FROM chapters WHERE novel_id = ? AND index_no = ?').get(novelId, indexNo) || null;
  }

  function nextIndex(novelId) {
    const row = db.prepare('SELECT COALESCE(MAX(index_no), 0) AS max_index FROM chapters WHERE novel_id = ?').get(novelId);
    return Number(row.max_index) + 1;
  }

  /** 同步章节全文索引；仅索引已过审章节。 */
  function reindex(chapter) {
    db.prepare('DELETE FROM chapter_search WHERE chapter_id = ?').run(chapter.id);
    if (chapter.review_status !== 'approved') return;
    db.prepare('INSERT INTO chapter_search (chapter_id, novel_id, title, body) VALUES (?, ?, ?, ?)')
      .run(chapter.id, chapter.novel_id, indexText(chapter.title), indexText(chapter.content));
  }

  function create({ novelId, title, content, volumeTitle = '', authorNote = '', wordCount = 0, reviewStatus = 'draft', indexNo }) {
    const timestamp = nowIso();
    const id = uuid();
    const position = Number.isSafeInteger(indexNo) && indexNo > 0 ? indexNo : nextIndex(novelId);
    db.prepare(`
      INSERT INTO chapters (id, novel_id, volume_title, index_no, title, content, author_note,
        word_count, review_status, published_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, novelId, volumeTitle, position, title, content, authorNote, wordCount, reviewStatus,
      reviewStatus === 'approved' ? timestamp : null, timestamp, timestamp);
    const chapter = findById(id);
    reindex(chapter);
    return chapter;
  }

  function update(id, patch = {}) {
    const map = {
      title: 'title', content: 'content', volumeTitle: 'volume_title',
      authorNote: 'author_note', wordCount: 'word_count'
    };
    const fields = [];
    const params = { id, updated_at: nowIso() };
    for (const [key, column] of Object.entries(map)) {
      if (patch[key] === undefined) continue;
      fields.push(`${column} = :${column}`);
      params[column] = nullable(patch[key]);
    }
    if (fields.length === 0) return findById(id);
    db.prepare(`UPDATE chapters SET ${fields.join(', ')}, updated_at = :updated_at WHERE id = :id`).run(params);
    const chapter = findById(id);
    reindex(chapter);
    return chapter;
  }

  function setReviewStatus(id, status, { note = '', reviewerId = null } = {}) {
    const timestamp = nowIso();
    const current = findById(id);
    if (!current) return null;
    const publishedAt = status === 'approved' ? (current.published_at || timestamp) : current.published_at;
    db.prepare(`
      UPDATE chapters SET review_status = ?, review_note = ?, reviewed_by = ?, reviewed_at = ?,
        published_at = ?, updated_at = ? WHERE id = ?
    `).run(status, note, nullable(reviewerId), timestamp, nullable(publishedAt), timestamp, id);
    const chapter = findById(id);
    reindex(chapter);
    return chapter;
  }

  /**
   * 删除章节。
   *
   * 两件事级联管不了，必须自己收尾：
   *  1. reading_progress.chapter_id 是 CASCADE，而它的主键是 (user_id, novel_id)——
   *     删一章会把读者整本书的进度行一起带走。所以先把落在这一章的进度改指相邻章节，
   *     实在没有别的章节时才让它随之消失。
   *  2. 评论随级联删除，但 novels.comment_count 是缓存列，不重算就会永久虚高。
   */
  function remove(id) {
    return transaction(() => {
      const chapter = findById(id);
      if (!chapter) return false;

      const fallback = db.prepare(`
        SELECT id, index_no FROM chapters
        WHERE novel_id = ? AND id != ?
        ORDER BY ABS(index_no - ?), index_no LIMIT 1
      `).get(chapter.novel_id, id, chapter.index_no);
      if (fallback) {
        db.prepare(`
          UPDATE reading_progress SET chapter_id = ?, chapter_index = ?, percent = 0, updated_at = ?
          WHERE novel_id = ? AND chapter_id = ?
        `).run(fallback.id, Number(fallback.index_no), nowIso(), chapter.novel_id, id);
      }

      db.prepare('DELETE FROM chapter_search WHERE chapter_id = ?').run(id);
      // 举报表没有外键，删掉章节与其评论后要顺手清掉指向它们的举报。
      db.prepare("DELETE FROM reports WHERE target_type = 'chapter' AND target_id = ?").run(id);
      db.prepare(`
        DELETE FROM reports WHERE target_type = 'comment'
          AND target_id IN (SELECT id FROM comments WHERE chapter_id = ?)
      `).run(id);
      const removed = db.prepare('DELETE FROM chapters WHERE id = ?').run(id).changes > 0;
      if (removed) {
        db.prepare(`
          UPDATE novels SET comment_count =
            (SELECT COUNT(*) FROM comments WHERE novel_id = ? AND status = 'published')
          WHERE id = ?
        `).run(chapter.novel_id, chapter.novel_id);
      }
      return removed;
    });
  }

  /**
   * 重排序号：把某章移动到目标位置，其余章节顺延。
   * 先把待移动章节置为负号避开 UNIQUE 约束，再整体重排。
   * 重排后要同步 reading_progress.chapter_index：它是冗余列，
   *「继续阅读」按它拼 /read/:slug/:index，不同步就会跳到别的章节。
   */
  function reorder(novelId, chapterId, targetIndex) {
    return transaction(() => {
      const ordered = db.prepare('SELECT id FROM chapters WHERE novel_id = ? ORDER BY index_no').all(novelId)
        .map((row) => row.id);
      const from = ordered.indexOf(chapterId);
      if (from < 0) return false;
      const to = Math.max(0, Math.min(ordered.length - 1, targetIndex - 1));
      if (from === to) return true;
      ordered.splice(to, 0, ordered.splice(from, 1)[0]);

      const stash = db.prepare('UPDATE chapters SET index_no = ? WHERE id = ?');
      ordered.forEach((id, position) => stash.run(-(position + 1), id));
      ordered.forEach((id, position) => stash.run(position + 1, id));

      const syncProgress = db.prepare(`
        UPDATE reading_progress SET chapter_index = ?, updated_at = ?
        WHERE novel_id = ? AND chapter_id = ?
      `);
      const timestamp = nowIso();
      ordered.forEach((id, position) => syncProgress.run(position + 1, timestamp, novelId, id));
      return true;
    });
  }

  /** 目录：默认只返回已过审章节，作者/审核视图可放开。 */
  function listForNovel(novelId, { status = 'approved', limit = 2000, offset = 0 } = {}) {
    const where = ['novel_id = ?'];
    const params = [novelId];
    if (status) { where.push('review_status = ?'); params.push(status); }
    const clause = `WHERE ${where.join(' AND ')}`;
    const total = Number(db.prepare(`SELECT COUNT(*) AS total FROM chapters ${clause}`).get(...params).total);
    const items = db.prepare(`SELECT ${LIST_COLUMNS} FROM chapters ${clause} ORDER BY index_no LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return { items, total };
  }

  /** 阅读页需要的上下章导航。 */
  function neighbors(novelId, indexNo, { status = 'approved' } = {}) {
    const statusClause = status ? 'AND review_status = ?' : '';
    const prevParams = status ? [novelId, indexNo, status] : [novelId, indexNo];
    const prev = db.prepare(`
      SELECT id, index_no, title FROM chapters
      WHERE novel_id = ? AND index_no < ? ${statusClause}
      ORDER BY index_no DESC LIMIT 1
    `).get(...prevParams) || null;
    const next = db.prepare(`
      SELECT id, index_no, title FROM chapters
      WHERE novel_id = ? AND index_no > ? ${statusClause}
      ORDER BY index_no LIMIT 1
    `).get(...prevParams) || null;
    return { prev, next };
  }

  function incrementViews(id, amount = 1) {
    db.prepare('UPDATE chapters SET view_count = view_count + ? WHERE id = ?').run(amount, id);
  }

  function recountComments(id) {
    db.prepare(`
      UPDATE chapters SET comment_count =
        (SELECT COUNT(*) FROM comments WHERE chapter_id = ? AND status = 'published') WHERE id = ?
    `).run(id, id);
  }

  /** 待审队列。 */
  function listPending({ limit = 20, offset = 0 } = {}) {
    const total = Number(db.prepare("SELECT COUNT(*) AS total FROM chapters WHERE review_status = 'pending'").get().total);
    const items = db.prepare(`
      SELECT c.id, c.novel_id, c.volume_title, c.index_no, c.title, c.word_count,
             c.review_status, c.review_note, c.view_count, c.comment_count,
             c.published_at, c.created_at, c.updated_at,
             n.title AS novel_title, n.slug AS novel_slug, u.username AS author_username
      FROM chapters c
      JOIN novels n ON n.id = c.novel_id
      JOIN users u ON u.id = n.author_id
      WHERE c.review_status = 'pending'
      ORDER BY c.created_at LIMIT ? OFFSET ?
    `).all(limit, offset);
    return { items, total };
  }

  /** 章节全文检索，返回带高亮的片段。 */
  function search(query, { novelId = null, limit = 20, offset = 0 } = {}) {
    const match = buildMatchExpression(query);
    if (!match.ok) return { ok: false, error: match.error };

    const extra = novelId ? 'AND c.novel_id = ?' : '';
    const params = [match.expression];
    if (novelId) params.push(novelId);

    const total = Number(db.prepare(`
      SELECT COUNT(*) AS total FROM chapter_search s
      JOIN chapters c ON c.id = s.chapter_id AND c.review_status = 'approved'
      JOIN novels n ON n.id = c.novel_id AND n.review_status = 'approved'
      WHERE chapter_search MATCH ? ${extra}
    `).get(...params).total);

    const rows = db.prepare(`
      SELECT c.id, c.novel_id, c.index_no, c.title, c.content, c.word_count, c.published_at,
             n.title AS novel_title, n.slug AS novel_slug, u.username AS author_username,
             bm25(chapter_search, 5.0, 1.0) AS score
      FROM chapter_search s
      JOIN chapters c ON c.id = s.chapter_id AND c.review_status = 'approved'
      JOIN novels n ON n.id = c.novel_id AND n.review_status = 'approved'
      JOIN users u ON u.id = n.author_id
      WHERE chapter_search MATCH ? ${extra}
      ORDER BY score LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    const items = rows.map((row) => ({
      id: row.id,
      novelId: row.novel_id,
      novelTitle: row.novel_title,
      novelSlug: row.novel_slug,
      authorUsername: row.author_username,
      indexNo: row.index_no,
      title: row.title,
      wordCount: Number(row.word_count || 0),
      snippet: highlight(row.content, query, { maxChars: 160 }),
      publishedAt: row.published_at
    }));
    return { ok: true, items, total };
  }

  return {
    findById, findByIndex, nextIndex, create, update, setReviewStatus, remove, reorder,
    listForNovel, neighbors, incrementViews, recountComments, listPending, search, reindex
  };
};
