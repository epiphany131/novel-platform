'use strict';

/** 互动：评论、评分、举报。 */

const express = require('express');
const { requireText, requireLine, toInt, cleanLine, isUuid, pagination, oneOf } = require('../lib/validate');
const { wrap, fail, badRequest, notFound, forbidden, isModerator, canManageNovel } = require('../lib/http');
const { comment: presentComment, paged } = require('../lib/present');

const REPORT_REASONS = ['spam', 'abuse', 'porn', 'violence', 'plagiarism', 'illegal', 'other'];
const REPORT_TARGETS = ['novel', 'chapter', 'comment', 'user'];
/** 每个用户 10 分钟内最多发这么多条评论，抵御灌水。 */
const COMMENT_BURST_LIMIT = 20;

module.exports = function createInteractRoutes({ db, auth, limiters, moderation }) {
  const router = express.Router();

  /* ---------- 评论 ---------- */

  router.get('/comments', auth.optional, wrap(async (req, res) => {
    const novelId = cleanLine(req.query.novelId);
    if (!isUuid(novelId)) return badRequest(res, '参数不合法');
    const novel = db.novels.findById(novelId);
    if (!novel || (novel.review_status !== 'approved' && !canManageNovel(req, novel))) {
      return notFound(res);
    }

    const chapterId = cleanLine(req.query.chapterId);
    if (chapterId && !isUuid(chapterId)) return badRequest(res, '参数不合法');
    if (chapterId) {
      const chapter = db.chapters.findById(chapterId);
      if (!chapter || chapter.novel_id !== novelId ||
          (chapter.review_status !== 'approved' && !canManageNovel(req, novel))) {
        return notFound(res, '章节不存在');
      }
    }

    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 20, maxSize: 50 });
    const canModerate = isModerator(req);
    const result = db.comments.listThread({
      novelId,
      chapterId: chapterId || null,
      viewerId: req.auth?.user?.id || null,
      isModerator: canModerate,
      limit: pageSize,
      offset
    });

    return res.set('Cache-Control', 'no-store').json(
      paged(result, { page, pageSize }, (row) => presentComment(row, { canModerate }))
    );
  }));

  router.post('/comments', auth.csrf, limiters.comment, wrap(async (req, res) => {
    const settings = db.getSettings();
    if (!settings.allowComments) return forbidden(res, '站点已关闭评论功能');
    if (req.auth.user.status === 'muted') return forbidden(res, '你已被禁言，无法发表评论');

    const novelId = cleanLine(req.body?.novelId);
    if (!isUuid(novelId)) return badRequest(res, '参数不合法');
    const novel = db.novels.findById(novelId);
    if (!novel || novel.review_status !== 'approved') return notFound(res);

    const chapterId = cleanLine(req.body?.chapterId);
    if (chapterId && !isUuid(chapterId)) return badRequest(res, '参数不合法');
    let chapter = null;
    if (chapterId) {
      chapter = db.chapters.findById(chapterId);
      if (!chapter || chapter.novel_id !== novelId || chapter.review_status !== 'approved') {
        return notFound(res, '章节不存在');
      }
    }

    const parentId = cleanLine(req.body?.parentId);
    let parent = null;
    if (parentId) {
      if (!isUuid(parentId)) return badRequest(res, '参数不合法');
      parent = db.comments.findById(parentId);
      if (!parent || parent.novel_id !== novelId) return notFound(res, '被回复的评论不存在');
      // 只允许两层：对回复的回复仍挂在同一个顶层评论下。
      if (parent.parent_id) parent = db.comments.findById(parent.parent_id);
      if (!parent || parent.novel_id !== novelId || parent.status !== 'published') {
        return notFound(res, '被回复的评论不存在');
      }
      const parentChapterId = parent.chapter_id || '';
      if (parentChapterId !== (chapterId || '')) return badRequest(res, '回复必须位于同一评论区');
    }

    const parsed = requireText(req.body?.content, { field: '评论内容', min: 1, max: 1000 });
    if (!parsed.ok) return badRequest(res, parsed.error);

    const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    if (db.comments.countRecentByUser(req.auth.user.id, since) >= COMMENT_BURST_LIMIT) {
      return fail(res, 429, '短时间内发表评论过多，请稍后再试', 'TOO_MANY_COMMENTS');
    }

    const inspection = moderation.filter.inspect(parsed.value);
    if (inspection.blocked) {
      return badRequest(res, '评论包含违规内容，无法发布');
    }
    // 命中待审词或站点要求先审时进入待审队列。
    const status = (inspection.needsReview || settings.requireCommentApproval) ? 'pending' : 'published';

    const created = db.comments.create({
      novelId,
      chapterId: chapterId || null,
      userId: req.auth.user.id,
      parentId: parent?.id || null,
      content: inspection.hits.some((hit) => hit.action === 'mask') ? inspection.masked : parsed.value,
      status,
      flaggedWords: inspection.words.join(',')
    });

    // 通知被回复者或作者，自己回自己不通知。
    const notifyTarget = parent ? parent.user_id : novel.author_id;
    if (status === 'published' && notifyTarget && notifyTarget !== req.auth.user.id) {
      db.notifications.push({
        userId: notifyTarget,
        type: parent ? 'comment_reply' : 'comment',
        title: parent ? '有人回复了你的评论' : `《${novel.title}》有新评论`,
        body: parsed.value.slice(0, 80),
        link: chapter ? `/read/${novel.slug}/${chapter.index_no}#comments` : `/novel/${novel.slug}#comments`
      });
    }

    return res.status(201).json({
      comment: presentComment(created, { canModerate: isModerator(req) }),
      pending: status === 'pending',
      message: status === 'pending' ? '评论已提交，等待审核后展示' : '评论已发布'
    });
  }));

  /** 删除自己的评论；管理员可删任意评论。 */
  router.delete('/comments/:id', auth.csrf, wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const comment = db.comments.findById(req.params.id);
    if (!comment) return notFound(res, '评论不存在');
    if (comment.user_id !== req.auth.user.id && !isModerator(req)) {
      return forbidden(res, '只能删除自己的评论');
    }
    db.comments.remove(comment.id);
    return res.json({ success: true });
  }));

  /* ---------- 评分 ---------- */

  router.post('/ratings', auth.csrf, limiters.write, wrap(async (req, res) => {
    if (!db.getSettings().allowRatings) return forbidden(res, '站点已关闭评分功能');
    const novelId = cleanLine(req.body?.novelId);
    const score = toInt(req.body?.score, { min: 1, max: 5 });
    if (!isUuid(novelId) || score === null) return badRequest(res, '请提交 1-5 之间的评分');

    const novel = db.novels.findById(novelId);
    if (!novel || novel.review_status !== 'approved') return notFound(res);
    if (novel.author_id === req.auth.user.id) return forbidden(res, '不能给自己的作品评分');

    db.library.rate(req.auth.user.id, novelId, score);
    const updated = db.novels.findById(novelId);
    return res.json({
      score,
      ratingAvg: Number(updated.rating_avg),
      ratingCount: Number(updated.rating_count),
      breakdown: db.library.ratingBreakdown(novelId)
    });
  }));

  router.delete('/ratings/:novelId', auth.csrf, wrap(async (req, res) => {
    if (!isUuid(req.params.novelId)) return badRequest(res, '参数不合法');
    db.library.unrate(req.auth.user.id, req.params.novelId);
    const updated = db.novels.findById(req.params.novelId);
    return res.json({
      score: null,
      ratingAvg: updated ? Number(updated.rating_avg) : 0,
      ratingCount: updated ? Number(updated.rating_count) : 0,
      breakdown: db.library.ratingBreakdown(req.params.novelId)
    });
  }));

  /* ---------- 举报 ---------- */

  router.post('/reports', auth.csrf, limiters.write, wrap(async (req, res) => {
    const targetType = oneOf(req.body?.targetType, REPORT_TARGETS);
    const targetId = cleanLine(req.body?.targetId);
    const reason = oneOf(req.body?.reason, REPORT_REASONS);
    if (!targetType || !isUuid(targetId) || !reason) return badRequest(res, '举报参数不完整');

    const parsed = requireText(req.body?.detail ?? '', { field: '补充说明', min: 0, max: 500 });
    if (!parsed.ok) return badRequest(res, parsed.error);

    // 校验目标确实存在，避免举报表堆积无效记录。
    const exists = {
      novel: () => db.novels.findById(targetId),
      chapter: () => db.chapters.findById(targetId),
      comment: () => db.comments.findById(targetId),
      user: () => db.users.findById(targetId)
    }[targetType]();
    if (!exists) return notFound(res, '举报对象不存在');

    if (db.reports.hasRecent(req.auth.user.id, targetType, targetId)) {
      return fail(res, 409, '你已举报过该内容，我们会尽快处理', 'ALREADY_REPORTED');
    }

    db.reports.create({
      targetType,
      targetId,
      reporterId: req.auth.user.id,
      reason,
      detail: parsed.value
    });
    return res.status(201).json({ success: true, message: '举报已提交，感谢你的反馈' });
  }));

  return router;
};
