'use strict';

/** 小说详情与目录（公开读取端）。 */

const express = require('express');
const { isSlug, pagination, cleanLine } = require('../lib/validate');
const { wrap, notFound } = require('../lib/http');
const { novelDetail, chapterListItem, novelCard, paged } = require('../lib/present');
const { isModerator, canManageNovel } = require('../lib/http');

module.exports = function createNovelRoutes({ db, auth }) {
  const router = express.Router();

  /**
   * 取小说并做可见性判断。
   * 未过审的作品只有作者本人与管理侧能看到。
   */
  function loadVisible(req, res) {
    const slug = cleanLine(req.params.slug);
    if (!isSlug(slug) && !/^[\w\-%\u4e00-\u9fa5]{1,120}$/.test(slug)) {
      notFound(res);
      return null;
    }
    const novel = db.novels.findBySlug(slug);
    if (!novel) {
      notFound(res);
      return null;
    }
    if (novel.review_status !== 'approved' && !canManageNovel(req, novel)) {
      notFound(res);
      return null;
    }
    return novel;
  }

  router.get('/:slug', auth.optional, wrap(async (req, res) => {
    const novel = loadVisible(req, res);
    if (!novel) return undefined;

    const canManage = canManageNovel(req, novel);
    const chapterStatus = canManage ? null : 'approved';
    const chapters = db.chapters.listForNovel(novel.id, { status: chapterStatus, limit: 3000 });

    const viewer = req.auth
      ? {
        favorited: db.library.isFavorite(req.auth.user.id, novel.id),
        rating: db.library.getRating(req.auth.user.id, novel.id),
        progress: db.library.getProgress(req.auth.user.id, novel.id),
        canEdit: canManage
      }
      : null;

    return res.set('Cache-Control', 'no-store').json({
      novel: novelDetail(novel, {
        tags: db.tags.forNovel(novel.id).map((tag) => tag.name),
        viewer,
        breakdown: db.library.ratingBreakdown(novel.id),
        chapters: chapters.items.map(chapterListItem)
      }),
      related: db.novels.related(novel, 6).map((row) => novelCard(row)),
      settings: {
        allowComments: db.getSettings().allowComments,
        allowRatings: db.getSettings().allowRatings
      }
    });
  }));

  /** 目录单独分页，长篇小说可按卷/分页加载。 */
  router.get('/:slug/chapters', auth.optional, wrap(async (req, res) => {
    const novel = loadVisible(req, res);
    if (!novel) return undefined;

    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 200, maxSize: 1000 });
    const status = canManageNovel(req, novel) ? null : 'approved';
    const result = db.chapters.listForNovel(novel.id, { status, limit: pageSize, offset });

    return res.set('Cache-Control', 'no-store').json({
      novel: { id: novel.id, slug: novel.slug, title: novel.title, chapterCount: Number(novel.chapter_count) },
      ...paged(result, { page, pageSize }, chapterListItem)
    });
  }));

  return router;
};
