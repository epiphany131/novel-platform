'use strict';

/** 发现：首页聚合、书库筛选、搜索、榜单、分类、标签、作者主页。 */

const express = require('express');
const { pagination, toInt, oneOf, cleanLine } = require('../lib/validate');
const { wrap, badRequest, notFound } = require('../lib/http');
const { novelCard, category, publicUser, paged, chapterListItem } = require('../lib/present');

const SORTS = ['latest', 'updated', 'hot', 'favorite', 'rating', 'words'];
const SERIAL_STATUSES = ['serializing', 'completed', 'paused'];

module.exports = function createDiscoverRoutes({ db, auth, limiters }) {
  const router = express.Router();

  /** 给列表结果批量补上标签，避免逐条查询。 */
  function withTags(rows) {
    const tagMap = db.tags.forNovels(rows.map((row) => row.id));
    return rows.map((row) => novelCard(row, { tags: tagMap.get(row.id) || [] }));
  }

  router.get('/home', auth.optional, wrap(async (req, res) => {
    const settings = db.getSettings();
    const featuredLimit = settings.homeFeaturedLimit;

    const featured = db.novels.list({ featured: true, sort: 'hot', limit: featuredLimit, offset: 0 });
    // 精选位不足时用热门作品补齐，避免首页空荡。
    const fillCount = Math.max(0, featuredLimit - featured.items.length);
    const filler = fillCount > 0 ? db.novels.ranking('hot', featuredLimit + fillCount) : { items: [] };
    const featuredIds = new Set(featured.items.map((row) => row.id));
    const featuredRows = [
      ...featured.items,
      ...(filler.items || filler).filter((row) => !featuredIds.has(row.id)).slice(0, fillCount)
    ];

    const overview = db.overview();
    const payload = {
      featured: withTags(featuredRows),
      latest: withTags(db.novels.ranking('latest', 12)),
      updated: withTags(db.novels.ranking('updated', 12)),
      rankings: {
        hot: withTags(db.novels.ranking('hot', 10)),
        favorite: withTags(db.novels.ranking('favorite', 10)),
        rating: withTags(db.novels.ranking('rating', 10))
      },
      completed: withTags(db.novels.list({ serialStatus: 'completed', sort: 'hot', limit: 8, offset: 0 }).items),
      categories: db.categories.list().map(category),
      tags: db.tags.popular(24),
      stats: {
        novels: overview.novels,
        chapters: overview.chapters,
        words: overview.words
      }
    };

    if (req.auth) {
      payload.continueReading = db.library.recentlyRead(req.auth.user.id, 6).map((row) => ({
        ...novelCard(row),
        progress: {
          chapterId: row.progress_chapter_id,
          chapterIndex: Number(row.progress_chapter_index),
          chapterTitle: row.progress_chapter_title || '',
          percent: Number(row.progress_percent),
          updatedAt: row.progress_updated_at
        }
      }));
    }

    return res.set('Cache-Control', 'no-store').json(payload);
  }));

  router.get('/library', wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 24, maxSize: 48 });
    const categorySlug = cleanLine(req.query.category);
    const categoryRow = categorySlug ? db.categories.findBySlug(categorySlug) : null;
    if (categorySlug && !categoryRow) return notFound(res, '分类不存在');

    const result = db.novels.list({
      categoryId: categoryRow?.id,
      tag: cleanLine(req.query.tag) || undefined,
      serialStatus: oneOf(req.query.status, SERIAL_STATUSES) || undefined,
      minWords: toInt(req.query.minWords, { min: 0, max: 10_000_000, fallback: 0 }),
      sort: oneOf(req.query.sort, SORTS, 'updated'),
      limit: pageSize,
      offset
    });

    const tagMap = db.tags.forNovels(result.items.map((row) => row.id));
    return res.set('Cache-Control', 'no-store').json({
      ...paged(result, { page, pageSize }, (row) => novelCard(row, { tags: tagMap.get(row.id) || [] })),
      filters: {
        category: categoryRow ? { name: categoryRow.name, slug: categoryRow.slug } : null,
        tag: cleanLine(req.query.tag) || null,
        status: oneOf(req.query.status, SERIAL_STATUSES),
        sort: oneOf(req.query.sort, SORTS, 'updated')
      }
    });
  }));

  router.get('/search', limiters.search, wrap(async (req, res) => {
    const query = cleanLine(req.query.q);
    if (!query) return badRequest(res, '请输入搜索关键词');
    if ([...query].length > 60) return badRequest(res, '搜索关键词过长');

    const scope = oneOf(req.query.scope, ['novel', 'chapter', 'all'], 'all');
    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 20, maxSize: 40 });
    const categorySlug = cleanLine(req.query.category);
    const categoryRow = categorySlug ? db.categories.findBySlug(categorySlug) : null;

    const payload = { query, scope, page, pageSize };

    if (scope === 'novel' || scope === 'all') {
      const result = db.novels.search(query, {
        limit: pageSize, offset, categoryId: categoryRow?.id || null
      });
      if (!result.ok) return badRequest(res, result.error);
      const tagMap = db.tags.forNovels(result.items.map((row) => row.id));
      payload.novels = {
        items: result.items.map((row) => novelCard(row, { tags: tagMap.get(row.id) || [] })),
        total: result.total,
        totalPages: Math.max(1, Math.ceil(result.total / pageSize))
      };
    }

    if (scope === 'chapter' || scope === 'all') {
      const result = db.chapters.search(query, {
        limit: scope === 'all' ? 10 : pageSize,
        offset: scope === 'all' ? 0 : offset
      });
      if (!result.ok) return badRequest(res, result.error);
      payload.chapters = {
        items: result.items,
        total: result.total,
        totalPages: Math.max(1, Math.ceil(result.total / pageSize))
      };
    }

    return res.set('Cache-Control', 'no-store').json(payload);
  }));

  router.get('/rank', wrap(async (req, res) => {
    const sort = oneOf(req.query.sort, SORTS, 'hot');
    const limit = toInt(req.query.limit, { min: 5, max: 100, fallback: 30 });
    const categorySlug = cleanLine(req.query.category);
    const categoryRow = categorySlug ? db.categories.findBySlug(categorySlug) : null;

    const result = db.novels.list({
      sort, limit, offset: 0, categoryId: categoryRow?.id
    });
    return res.set('Cache-Control', 'no-store').json({
      sort,
      category: categoryRow ? { name: categoryRow.name, slug: categoryRow.slug } : null,
      items: withTags(result.items)
    });
  }));

  router.get('/categories', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store').json({ items: db.categories.list().map(category) });
  }));

  router.get('/tags', wrap(async (req, res) => {
    const limit = toInt(req.query.limit, { min: 5, max: 100, fallback: 40 });
    res.set('Cache-Control', 'no-store').json({ items: db.tags.popular(limit) });
  }));

  router.get('/authors/:username', wrap(async (req, res) => {
    const username = cleanLine(req.params.username);
    const found = db.users.publicAuthor(username);
    if (!found) return notFound(res, '作者不存在');

    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 12, maxSize: 24 });
    const novels = db.novels.list({
      authorId: found.user.id,
      sort: oneOf(req.query.sort, SORTS, 'updated'),
      limit: pageSize,
      offset
    });
    const tagMap = db.tags.forNovels(novels.items.map((row) => row.id));

    return res.set('Cache-Control', 'no-store').json({
      author: publicUser(found.user),
      stats: {
        novels: Number(found.stats.novels),
        words: Number(found.stats.words),
        views: Number(found.stats.views),
        favorites: Number(found.stats.favorites)
      },
      novels: paged(novels, { page, pageSize }, (row) => novelCard(row, { tags: tagMap.get(row.id) || [] }))
    });
  }));

  return router;
};
