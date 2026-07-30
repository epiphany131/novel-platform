'use strict';

/** 阅读器、书架、阅读进度、通知。 */

const express = require('express');
const { toInt, cleanLine, pagination, oneOf, isUuid } = require('../lib/validate');
const { renderNovelMarkdown } = require('../lib/markdown');
const { wrap, badRequest, notFound, canManageNovel } = require('../lib/http');
const { chapterContent, shelfItem, notification, paged } = require('../lib/present');

/** 同一访客对同一章节的重复浏览在此窗口内只计一次。 */
const VIEW_DEDUPE_MS = 30 * 60 * 1000;
const VIEW_CACHE_MAX = 50000;

module.exports = function createReadingRoutes({ db, auth, limiters }) {
  const router = express.Router();

  /**
   * 浏览量去重缓存。key = 章节 + 访客标识。
   * 进程内缓存，重启后重新计数；这对浏览量这种非精确指标是可接受的取舍。
   */
  const viewCache = new Map();

  function shouldCountView(key) {
    const now = Date.now();
    if (viewCache.size > VIEW_CACHE_MAX) {
      for (const [cached, expiresAt] of viewCache) {
        if (expiresAt <= now) viewCache.delete(cached);
        if (viewCache.size <= VIEW_CACHE_MAX / 2) break;
      }
      // 清理后仍然过大时，直接丢掉最旧的一半。
      if (viewCache.size > VIEW_CACHE_MAX) {
        const keys = [...viewCache.keys()].slice(0, Math.floor(viewCache.size / 2));
        for (const stale of keys) viewCache.delete(stale);
      }
    }
    const existing = viewCache.get(key);
    if (existing && existing > now) return false;
    viewCache.set(key, now + VIEW_DEDUPE_MS);
    return true;
  }

  /* ---------- 阅读正文 ---------- */

  router.get('/read/:slug/:index', auth.optional, limiters.read, wrap(async (req, res) => {
    const slug = cleanLine(req.params.slug);
    const indexNo = toInt(req.params.index, { min: 1, max: 100000 });
    if (!slug || indexNo === null) return notFound(res);

    const novel = db.novels.findBySlug(slug);
    if (!novel) return notFound(res);

    const canManage = canManageNovel(req, novel);
    if (novel.review_status !== 'approved' && !canManage) return notFound(res);

    const chapter = db.chapters.findByIndex(novel.id, indexNo);
    if (!chapter) return notFound(res, '章节不存在');
    if (chapter.review_status !== 'approved' && !canManage) {
      return notFound(res, '该章节尚未发布');
    }

    const rendered = renderNovelMarkdown(chapter.content);
    const neighbors = db.chapters.neighbors(novel.id, indexNo, {
      status: canManage ? null : 'approved'
    });

    // 只对公开访问计数，作者预览自己的章节不刷浏览量。
    if (!canManage) {
      const viewerKey = req.auth ? `u:${req.auth.user.id}` : `ip:${req.ip || 'unknown'}`;
      if (shouldCountView(`${chapter.id}:${viewerKey}`)) {
        db.chapters.incrementViews(chapter.id);
        db.novels.incrementViews(novel.id);
        db.stats.recordView(novel.id);
      }
    }

    // 登录用户自动记录阅读进度；刷新同一章时保留原滚动百分比。
    // 未登录用户由前端存 localStorage。
    if (req.auth) {
      const existingProgress = db.library.getProgress(req.auth.user.id, novel.id);
      db.library.saveProgress(req.auth.user.id, {
        novelId: novel.id,
        chapterId: chapter.id,
        chapterIndex: indexNo,
        percent: existingProgress?.chapter_id === chapter.id ? Number(existingProgress.percent) : 0
      });
    }

    return res.set('Cache-Control', 'no-store').json({
      chapter: chapterContent(chapter, { html: rendered.html, toc: rendered.toc, novel, neighbors }),
      novel: {
        id: novel.id,
        slug: novel.slug,
        title: novel.title,
        author: { username: novel.author_username, displayName: novel.pen_name || novel.author_display_name },
        chapterCount: Number(novel.chapter_count),
        serialStatus: novel.serial_status
      },
      viewer: req.auth ? { favorited: db.library.isFavorite(req.auth.user.id, novel.id) } : null,
      settings: { allowComments: db.getSettings().allowComments }
    });
  }));

  /* ---------- 阅读进度 ---------- */

  router.post('/progress', auth.csrf, wrap(async (req, res) => {
    const novelId = cleanLine(req.body?.novelId);
    const chapterId = cleanLine(req.body?.chapterId);
    const percent = toInt(req.body?.percent, { min: 0, max: 100, fallback: 0 });
    if (!isUuid(novelId) || !isUuid(chapterId)) return badRequest(res, '参数不合法');

    const chapter = db.chapters.findById(chapterId);
    if (!chapter || chapter.novel_id !== novelId) return notFound(res, '章节不存在');
    const novel = db.novels.findById(novelId);
    const canManage = novel && canManageNovel(req, novel);
    if (!novel || (novel.review_status !== 'approved' && !canManage) ||
        (chapter.review_status !== 'approved' && !canManage)) {
      return notFound(res, '章节不存在或尚未发布');
    }

    const progress = db.library.saveProgress(req.auth.user.id, {
      novelId,
      chapterId,
      chapterIndex: Number(chapter.index_no),
      percent
    });
    return res.json({
      progress: {
        chapterId: progress.chapter_id,
        chapterIndex: Number(progress.chapter_index),
        percent: Number(progress.percent),
        updatedAt: progress.updated_at
      }
    });
  }));

  router.delete('/progress/:novelId', auth.csrf, wrap(async (req, res) => {
    if (!isUuid(req.params.novelId)) return badRequest(res, '参数不合法');
    const removed = db.library.clearProgress(req.auth.user.id, req.params.novelId);
    return res.json({ success: removed });
  }));

  /* ---------- 书架 ---------- */

  router.get('/shelf', auth.required, wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 24, maxSize: 48 });
    const sort = oneOf(req.query.sort, ['recent', 'update', 'title'], 'recent');
    const result = db.library.listShelf(req.auth.user.id, { limit: pageSize, offset, sort });
    return res.set('Cache-Control', 'no-store').json({
      ...paged(result, { page, pageSize }, shelfItem),
      recentlyRead: db.library.recentlyRead(req.auth.user.id, 6).map((row) => ({
        id: row.id,
        slug: row.slug,
        title: row.title,
        coverUrl: row.cover_filename ? `/covers/${row.cover_filename}` : '',
        chapterIndex: Number(row.progress_chapter_index),
        chapterTitle: row.progress_chapter_title || '',
        percent: Number(row.progress_percent),
        updatedAt: row.progress_updated_at
      }))
    });
  }));

  router.post('/shelf/:novelId', auth.csrf, limiters.write, wrap(async (req, res) => {
    if (!isUuid(req.params.novelId)) return badRequest(res, '参数不合法');
    const novel = db.novels.findById(req.params.novelId);
    if (!novel || novel.review_status !== 'approved') return notFound(res);

    const added = db.library.addFavorite(req.auth.user.id, novel.id);
    // 作者能收到收藏提醒，但自己收藏自己的作品不通知。
    if (added && novel.author_id !== req.auth.user.id) {
      db.notifications.push({
        userId: novel.author_id,
        type: 'favorite',
        title: `《${novel.title}》被收藏了`,
        body: `${req.auth.user.displayName || req.auth.user.username} 收藏了你的作品`,
        link: `/novel/${novel.slug}`
      });
    }
    return res.json({
      favorited: true,
      favoriteCount: Number(db.novels.findById(novel.id).favorite_count)
    });
  }));

  router.delete('/shelf/:novelId', auth.csrf, limiters.write, wrap(async (req, res) => {
    if (!isUuid(req.params.novelId)) return badRequest(res, '参数不合法');
    db.library.removeFavorite(req.auth.user.id, req.params.novelId);
    const novel = db.novels.findById(req.params.novelId);
    return res.json({
      favorited: false,
      favoriteCount: novel ? Number(novel.favorite_count) : 0
    });
  }));

  /* ---------- 通知 ---------- */

  router.get('/notifications', auth.required, wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 20, maxSize: 50 });
    const unreadOnly = req.query.unread === '1' || req.query.unread === 'true';
    const result = db.notifications.list(req.auth.user.id, { unreadOnly, limit: pageSize, offset });
    return res.set('Cache-Control', 'no-store').json({
      ...paged(result, { page, pageSize }, notification),
      unreadCount: db.notifications.countUnread(req.auth.user.id)
    });
  }));

  router.post('/notifications/:id/read', auth.csrf, wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    // 不属于当前用户的 id 返回 404，避免通过响应差异探测他人通知是否存在。
    if (!db.notifications.findOwned(req.auth.user.id, req.params.id)) return notFound(res, '通知不存在');
    db.notifications.markRead(req.auth.user.id, req.params.id);
    return res.json({ success: true, unreadCount: db.notifications.countUnread(req.auth.user.id) });
  }));

  router.post('/notifications/read-all', auth.csrf, wrap(async (req, res) => {
    const marked = db.notifications.markAllRead(req.auth.user.id);
    return res.json({ success: true, marked, unreadCount: 0 });
  }));

  router.delete('/notifications/:id', auth.csrf, wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const removed = db.notifications.remove(req.auth.user.id, req.params.id);
    if (!removed) return notFound(res, '通知不存在');
    return res.json({ success: true, unreadCount: db.notifications.countUnread(req.auth.user.id) });
  }));

  return router;
};
