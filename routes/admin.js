'use strict';

/** 管理后台：审核、用户、举报、分类、敏感词、设置与审计。 */

const express = require('express');
const {
  cleanLine, requireLine, optionalLine, optionalText, oneOf, toInt,
  toBool, isUuid, pagination, slugify
} = require('../lib/validate');
const { patchSettings, publicSettings } = require('../lib/settings');
const {
  wrap, badRequest, notFound, forbidden, audit, notify
} = require('../lib/http');
const {
  authorNovel, chapterListItem, comment, adminUser, report, auditEntry,
  category, paged
} = require('../lib/present');

const REVIEW_STATUSES = ['approved', 'rejected', 'removed'];
const COMMENT_STATUSES = ['published', 'pending', 'hidden', 'removed'];
const USER_ROLES = ['reader', 'author', 'moderator', 'admin'];
const USER_STATUSES = ['active', 'muted', 'banned'];

module.exports = function createAdminRoutes({ db, auth, moderation, limiters }) {
  const router = express.Router();

  router.use(auth.moderator);

  function requireAdmin(req, res) {
    if (req.auth.user.role !== 'admin') {
      forbidden(res, '该操作仅管理员可执行');
      return false;
    }
    return true;
  }

  function syncNovelIndex(novel) {
    const tags = db.tags.forNovel(novel.id).map((tag) => tag.name);
    db.novels.reindex(novel, tags);
  }

  router.get('/overview', wrap(async (req, res) => {
    const pendingNovels = db.novels.list({ status: 'pending', sort: 'latest', limit: 6, offset: 0 });
    const pendingChapters = db.chapters.listPending({ limit: 6, offset: 0 });
    const openReports = db.reports.list({ status: 'open', limit: 6, offset: 0 });
    return res.set('Cache-Control', 'no-store').json({
      overview: db.overview(),
      trend: db.stats.siteTrend(30),
      pendingNovels: pendingNovels.items.map((row) => authorNovel(row, {
        tags: db.tags.forNovel(row.id).map((tag) => tag.name)
      })),
      pendingChapters: pendingChapters.items.map(chapterListItem),
      reports: openReports.items.map((row) => report(row, db.reports.describeTarget(row)))
    });
  }));

  /* ---------- 作品审核 ---------- */

  router.get('/novels', wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 20, maxSize: 50 });
    const status = oneOf(req.query.status, ['draft', 'pending', 'approved', 'rejected', 'removed'], 'pending');
    const result = db.novels.list({
      status,
      keyword: cleanLine(req.query.q) || undefined,
      sort: oneOf(req.query.sort, ['latest', 'updated', 'hot', 'favorite', 'rating'], 'latest'),
      limit: pageSize,
      offset
    });
    const tagMap = db.tags.forNovels(result.items.map((row) => row.id));
    return res.set('Cache-Control', 'no-store').json(
      paged(result, { page, pageSize }, (row) => authorNovel(row, { tags: tagMap.get(row.id) || [] }))
    );
  }));

  router.post('/novels/:id/review', auth.csrf, limiters.write, wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const novel = db.novels.findById(req.params.id);
    if (!novel) return notFound(res, '作品不存在');
    const status = oneOf(req.body?.status, REVIEW_STATUSES);
    if (!status) return badRequest(res, '审核状态不合法');
    /*
     * 草稿不进审核流程：作者还没送审，版主直接过审等于代替作者发布，
     * 也绕过了送审路径上的字数与敏感词校验。
     */
    if (novel.review_status === 'draft') {
      return badRequest(res, '作品仍是草稿，作者尚未提交审核');
    }
    const noteResult = optionalText(req.body?.note, { field: '审核意见', max: 500 });
    if (!noteResult.ok) return badRequest(res, noteResult.error);
    if ((status === 'rejected' || status === 'removed') && !noteResult.value) {
      return badRequest(res, '拒绝或下架时必须填写原因');
    }

    const updated = db.novels.setReviewStatus(novel.id, status, {
      note: noteResult.value,
      reviewerId: req.auth.user.id
    });
    syncNovelIndex(updated);
    db.novels.recountChapters(novel.id);
    notify(db, {
      userId: novel.author_id,
      type: 'novel_review',
      title: status === 'approved' ? `《${novel.title}》已通过审核` : `《${novel.title}》审核结果：${status === 'removed' ? '已下架' : '未通过'}`,
      body: noteResult.value,
      link: `/studio/novels/${novel.id}`
    });
    audit(db, req, {
      action: `novel.review.${status}`, targetType: 'novel', targetId: novel.id,
      detail: { note: noteResult.value, previous: novel.review_status }
    });
    return res.json({
      novel: authorNovel(db.novels.findById(novel.id), {
        tags: db.tags.forNovel(novel.id).map((tag) => tag.name)
      })
    });
  }));

  router.post('/novels/:id/featured', auth.csrf, wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const novel = db.novels.findById(req.params.id);
    if (!novel) return notFound(res, '作品不存在');
    if (novel.review_status !== 'approved') return badRequest(res, '只有已发布作品可以设为精选');
    const updated = db.novels.setFeatured(novel.id, toBool(req.body?.featured));
    audit(db, req, {
      action: 'novel.featured', targetType: 'novel', targetId: novel.id,
      detail: { featured: Boolean(updated.featured) }
    });
    return res.json({ novel: authorNovel(updated) });
  }));

  /* ---------- 章节审核 ---------- */

  router.get('/chapters', wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 20, maxSize: 50 });
    const status = oneOf(req.query.status, ['pending'], 'pending');
    const result = db.chapters.listPending({ limit: pageSize, offset });
    return res.set('Cache-Control', 'no-store').json(
      paged(result, { page, pageSize }, chapterListItem)
    );
  }));

  router.get('/chapters/:id', wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const chapter = db.chapters.findById(req.params.id);
    if (!chapter) return notFound(res, '章节不存在');
    const novel = db.novels.findById(chapter.novel_id);
    return res.set('Cache-Control', 'no-store').json({
      chapter: {
        ...chapterListItem(chapter),
        content: chapter.content,
        authorNote: chapter.author_note || ''
      },
      novel: novel ? { id: novel.id, title: novel.title, slug: novel.slug, authorUsername: novel.author_username } : null
    });
  }));

  router.post('/chapters/:id/review', auth.csrf, limiters.write, wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const chapter = db.chapters.findById(req.params.id);
    if (!chapter) return notFound(res, '章节不存在');
    const novel = db.novels.findById(chapter.novel_id);
    if (!novel) return notFound(res, '所属作品不存在');
    const status = oneOf(req.body?.status, REVIEW_STATUSES);
    if (!status) return badRequest(res, '审核状态不合法');
    // 同作品审核：草稿章节还没送审，不该由版主代替作者发布。
    if (chapter.review_status === 'draft') {
      return badRequest(res, '章节仍是草稿，作者尚未提交审核');
    }
    const noteResult = optionalText(req.body?.note, { field: '审核意见', max: 500 });
    if (!noteResult.ok) return badRequest(res, noteResult.error);
    if ((status === 'rejected' || status === 'removed') && !noteResult.value) {
      return badRequest(res, '拒绝或下架时必须填写原因');
    }

    const updated = db.chapters.setReviewStatus(chapter.id, status, {
      note: noteResult.value,
      reviewerId: req.auth.user.id
    });
    db.novels.recountChapters(novel.id);
    notify(db, {
      userId: novel.author_id,
      type: 'chapter_review',
      title: `《${novel.title}》第 ${chapter.index_no} 章${status === 'approved' ? '已发布' : status === 'removed' ? '已下架' : '未通过审核'}`,
      body: noteResult.value,
      link: `/studio/chapters/${chapter.id}`
    });
    audit(db, req, {
      action: `chapter.review.${status}`, targetType: 'chapter', targetId: chapter.id,
      detail: { novelId: novel.id, note: noteResult.value, previous: chapter.review_status }
    });
    return res.json({ chapter: chapterListItem(updated) });
  }));

  /* ---------- 评论审核 ---------- */

  router.get('/comments', wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 20, maxSize: 50 });
    const status = oneOf(req.query.status, COMMENT_STATUSES, 'pending');
    const result = db.comments.list({ status, limit: pageSize, offset });
    return res.set('Cache-Control', 'no-store').json(
      paged(result, { page, pageSize }, (row) => comment(row, { canModerate: true }))
    );
  }));

  router.post('/comments/:id/status', auth.csrf, limiters.write, wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const existing = db.comments.findById(req.params.id);
    if (!existing) return notFound(res, '评论不存在');
    const status = oneOf(req.body?.status, COMMENT_STATUSES);
    if (!status) return badRequest(res, '评论状态不合法');
    const updated = db.comments.setStatus(existing.id, status);
    if (status === 'published' && existing.status !== 'published') {
      const novel = db.novels.findById(existing.novel_id);
      if (novel && novel.author_id !== existing.user_id) {
        notify(db, {
          userId: novel.author_id,
          type: 'comment',
          title: `《${novel.title}》有新评论`,
          body: existing.content.slice(0, 80),
          link: `/novel/${novel.slug}#comments`
        });
      }
    }
    audit(db, req, {
      action: `comment.status.${status}`, targetType: 'comment', targetId: existing.id,
      detail: { previous: existing.status }
    });
    return res.json({ comment: comment(updated, { canModerate: true }) });
  }));

  /* ---------- 举报 ---------- */

  router.get('/reports', wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 20, maxSize: 50 });
    const status = oneOf(req.query.status, ['open', 'resolved', 'rejected'], 'open');
    const targetType = oneOf(req.query.targetType, ['novel', 'chapter', 'comment', 'user'], '');
    const result = db.reports.list({ status, targetType, limit: pageSize, offset });
    return res.set('Cache-Control', 'no-store').json(
      paged(result, { page, pageSize }, (row) => report(row, db.reports.describeTarget(row)))
    );
  }));

  router.post('/reports/:id/resolve', auth.csrf, limiters.write, wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const existing = db.reports.findById(req.params.id);
    if (!existing) return notFound(res, '举报不存在');
    const status = oneOf(req.body?.status, ['resolved', 'rejected']);
    if (!status) return badRequest(res, '处理状态不合法');
    const noteResult = optionalText(req.body?.note, { field: '处理说明', max: 500 });
    if (!noteResult.ok) return badRequest(res, noteResult.error);
    const updated = db.reports.resolve(existing.id, {
      status,
      handlerId: req.auth.user.id,
      note: noteResult.value
    });
    audit(db, req, {
      action: `report.${status}`, targetType: 'report', targetId: existing.id,
      detail: { targetType: existing.target_type, targetId: existing.target_id, note: noteResult.value }
    });
    return res.json({ report: report(updated, db.reports.describeTarget(updated)) });
  }));

  /* ---------- 用户 ---------- */

  router.get('/users', wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 20, maxSize: 100 });
    const role = oneOf(req.query.role, USER_ROLES, '');
    const status = oneOf(req.query.status, USER_STATUSES, '');
    const result = db.users.list({
      role,
      status,
      keyword: cleanLine(req.query.q) || undefined,
      limit: pageSize,
      offset
    });
    return res.set('Cache-Control', 'no-store').json(
      paged(result, { page, pageSize }, adminUser)
    );
  }));

  router.post('/users/:id/role', auth.csrf, wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const user = db.users.findById(req.params.id);
    if (!user) return notFound(res, '用户不存在');
    const role = oneOf(req.body?.role, USER_ROLES);
    if (!role) return badRequest(res, '角色不合法');
    if (user.role === 'admin' && role !== 'admin' && db.users.countAdmins() <= 1) {
      return badRequest(res, '不能降级最后一个管理员');
    }
    if (user.id === req.auth.user.id && role !== 'admin') return badRequest(res, '不能降级当前登录账号');
    const updated = db.users.setRole(user.id, role);
    audit(db, req, {
      action: 'user.role', targetType: 'user', targetId: user.id,
      detail: { previous: user.role, role }
    });
    return res.json({ user: adminUser(updated) });
  }));

  router.post('/users/:id/status', auth.csrf, wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const user = db.users.findById(req.params.id);
    if (!user) return notFound(res, '用户不存在');
    if (user.id === req.auth.user.id) return badRequest(res, '不能修改当前登录账号的状态');
    const status = oneOf(req.body?.status, USER_STATUSES);
    if (!status) return badRequest(res, '账号状态不合法');
    const reasonResult = optionalText(req.body?.reason, { field: '原因', max: 300 });
    if (!reasonResult.ok) return badRequest(res, reasonResult.error);
    if ((status === 'muted' || status === 'banned') && !reasonResult.value) {
      return badRequest(res, '禁言或封禁时必须填写原因');
    }
    const updated = db.users.setStatus(user.id, status, reasonResult.value);
    audit(db, req, {
      action: `user.status.${status}`, targetType: 'user', targetId: user.id,
      detail: { previous: user.status, reason: reasonResult.value }
    });
    return res.json({ user: adminUser(updated) });
  }));

  /* ---------- 分类 ---------- */

  router.get('/categories', wrap(async (req, res) => {
    return res.set('Cache-Control', 'no-store').json({ items: db.categories.list().map(category) });
  }));

  router.post('/categories', auth.csrf, wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    const name = requireLine(req.body?.name, { field: '分类名', min: 2, max: 30 });
    const description = optionalText(req.body?.description, { field: '分类说明', max: 200 });
    if (!name.ok) return badRequest(res, name.error);
    if (!description.ok) return badRequest(res, description.error);
    const rawSlug = cleanLine(req.body?.slug) || slugify(name.value, 'category');
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rawSlug)) return badRequest(res, '分类标识只能包含小写字母、数字和短横线');
    if (db.categories.findBySlug(rawSlug)) return badRequest(res, '分类标识已存在');
    const created = db.categories.create({
      name: name.value,
      slug: rawSlug,
      description: description.value,
      sortOrder: toInt(req.body?.sortOrder, { min: 0, max: 10000, fallback: 0 })
    });
    audit(db, req, { action: 'category.create', targetType: 'category', targetId: created.id });
    return res.status(201).json({ category: category(created) });
  }));

  router.patch('/categories/:id', auth.csrf, wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const existing = db.categories.findById(req.params.id);
    if (!existing) return notFound(res, '分类不存在');
    const patch = {};
    if (req.body?.name !== undefined) {
      const parsed = requireLine(req.body.name, { field: '分类名', min: 2, max: 30 });
      if (!parsed.ok) return badRequest(res, parsed.error);
      patch.name = parsed.value;
    }
    if (req.body?.description !== undefined) {
      const parsed = optionalText(req.body.description, { field: '分类说明', max: 200 });
      if (!parsed.ok) return badRequest(res, parsed.error);
      patch.description = parsed.value;
    }
    if (req.body?.slug !== undefined) {
      const candidate = cleanLine(req.body.slug);
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(candidate)) return badRequest(res, '分类标识格式不正确');
      const duplicate = db.categories.findBySlug(candidate);
      if (duplicate && duplicate.id !== existing.id) return badRequest(res, '分类标识已存在');
      patch.slug = candidate;
    }
    if (req.body?.sortOrder !== undefined) {
      const parsed = toInt(req.body.sortOrder, { min: 0, max: 10000 });
      if (parsed === null) return badRequest(res, '排序值不合法');
      patch.sortOrder = parsed;
    }
    const updated = db.categories.update(existing.id, patch);
    audit(db, req, { action: 'category.update', targetType: 'category', targetId: existing.id });
    return res.json({ category: category(updated) });
  }));

  router.delete('/categories/:id', auth.csrf, wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const existing = db.categories.findById(req.params.id);
    if (!existing) return notFound(res, '分类不存在');
    db.categories.remove(existing.id);
    audit(db, req, { action: 'category.delete', targetType: 'category', targetId: existing.id, detail: { name: existing.name } });
    return res.json({ success: true });
  }));

  /* ---------- 敏感词 ---------- */

  router.get('/sensitive-words', wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    return res.set('Cache-Control', 'no-store').json({ items: db.listSensitiveWords() });
  }));

  router.post('/sensitive-words', auth.csrf, wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    const word = requireLine(req.body?.word, { field: '敏感词', min: 2, max: 50 });
    const label = optionalLine(req.body?.label, { field: '分类标签', max: 30 });
    const action = oneOf(req.body?.action, ['block', 'review', 'mask']);
    if (!word.ok) return badRequest(res, word.error);
    if (!label.ok) return badRequest(res, label.error);
    if (!action) return badRequest(res, '处理动作不合法');
    if (db.listSensitiveWords().some((row) => row.word.toLowerCase() === word.value.toLowerCase())) {
      return badRequest(res, '该敏感词已存在');
    }
    const created = db.addSensitiveWord({ word: word.value, action, label: label.value });
    moderation.rebuild();
    audit(db, req, { action: 'sensitive_word.create', targetType: 'sensitive_word', targetId: created.id });
    return res.status(201).json({ word: created });
  }));

  router.delete('/sensitive-words/:id', auth.csrf, wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    if (!isUuid(req.params.id)) return badRequest(res, '参数不合法');
    const removed = db.deleteSensitiveWord(req.params.id);
    if (!removed) return notFound(res, '敏感词不存在');
    moderation.rebuild();
    audit(db, req, { action: 'sensitive_word.delete', targetType: 'sensitive_word', targetId: req.params.id });
    return res.json({ success: true });
  }));

  /* ---------- 站点设置 ---------- */

  router.get('/settings', wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    return res.set('Cache-Control', 'no-store').json({ settings: db.getSettings() });
  }));

  router.patch('/settings', auth.csrf, wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    const result = patchSettings(db.getSettings(), req.body);
    if (!result.ok) return badRequest(res, result.error);
    const saved = db.saveSettings(result.value);
    audit(db, req, { action: 'settings.update', targetType: 'settings', detail: { keys: Object.keys(req.body || {}) } });
    return res.json({ settings: saved, public: publicSettings(saved) });
  }));

  /* ---------- 审计日志 ---------- */

  router.get('/audit', wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 50, maxSize: 100 });
    const result = db.audit.list({
      action: cleanLine(req.query.action) || undefined,
      actorId: isUuid(req.query.actorId) ? req.query.actorId : undefined,
      targetId: isUuid(req.query.targetId) ? req.query.targetId : undefined,
      limit: pageSize,
      offset
    });
    return res.set('Cache-Control', 'no-store').json(
      paged(result, { page, pageSize }, auditEntry)
    );
  }));

  router.post('/maintenance', auth.csrf, wrap(async (req, res) => {
    if (!requireAdmin(req, res)) return undefined;
    const result = db.maintenance();
    audit(db, req, { action: 'system.maintenance', targetType: 'system', detail: result });
    return res.json({ success: true, result });
  }));

  return router;
};
