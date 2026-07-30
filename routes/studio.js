'use strict';

/** 作者创作中心：作品、章节、封面、评论与数据。 */

const express = require('express');
const {
  requireLine, optionalLine, optionalText, requireText, parseTags, slugify,
  oneOf, toInt, isUuid, pagination, countWords, cleanLine
} = require('../lib/validate');
const { parseCoverUpload, saveCover, deleteCover, UploadError } = require('../lib/cover');
const { wrap, badRequest, notFound, forbidden, collect, audit, canManageNovel } = require('../lib/http');
const {
  authorNovel, chapterListItem, chapterDraft, comment, paged
} = require('../lib/present');

const SERIAL_STATUSES = ['serializing', 'completed', 'paused'];

module.exports = function createStudioRoutes({ db, auth, moderation, limiters, coversDir }) {
  const router = express.Router();

  router.use(auth.author);

  function managedNovel(req, res, id = req.params.id) {
    if (!isUuid(id)) {
      badRequest(res, '参数不合法');
      return null;
    }
    const novel = db.novels.findById(id);
    if (!novel) {
      notFound(res, '作品不存在');
      return null;
    }
    if (novel.author_id !== req.auth.user.id && req.auth.user.role !== 'admin') {
      forbidden(res, '只能管理自己的作品');
      return null;
    }
    return novel;
  }

  function managedChapter(req, res, id = req.params.id) {
    if (!isUuid(id)) {
      badRequest(res, '参数不合法');
      return null;
    }
    const chapter = db.chapters.findById(id);
    if (!chapter) {
      notFound(res, '章节不存在');
      return null;
    }
    const novel = db.novels.findById(chapter.novel_id);
    if (!novel || (novel.author_id !== req.auth.user.id && req.auth.user.role !== 'admin')) {
      forbidden(res, '只能管理自己的章节');
      return null;
    }
    return { chapter, novel };
  }

  function novelInput(body, { partial = false } = {}) {
    const entries = [];
    if (!partial || body?.title !== undefined) {
      entries.push(['title', requireLine(body?.title, { field: '作品名', min: 2, max: 60 })]);
    }
    if (!partial || body?.synopsis !== undefined) {
      entries.push(['synopsis', optionalText(body?.synopsis, { field: '作品简介', max: 2000 })]);
    }
    if (!partial || body?.penName !== undefined) {
      entries.push(['penName', optionalLine(body?.penName, { field: '笔名', max: 30 })]);
    }
    if (!partial || body?.tags !== undefined) entries.push(['tags', parseTags(body?.tags)]);
    const parsed = collect(entries);
    if (!parsed.ok) return parsed;

    const categoryId = body?.categoryId === '' || body?.categoryId == null ? null : cleanLine(body.categoryId);
    if ((!partial || body?.categoryId !== undefined) && categoryId && !isUuid(categoryId)) {
      return { ok: false, error: '分类参数不合法' };
    }
    const serialStatus = body?.serialStatus === undefined
      ? undefined
      : oneOf(body.serialStatus, SERIAL_STATUSES);
    if (body?.serialStatus !== undefined && !serialStatus) {
      return { ok: false, error: '连载状态不合法' };
    }
    return { ok: true, value: { ...parsed.value, categoryId, serialStatus } };
  }

  function inspectNovel(title, synopsis, tags = []) {
    return moderation.filter.inspect([title, synopsis, tags.join(' ')].join('\n'));
  }

  function inspectChapter(title, content, authorNote = '') {
    return moderation.filter.inspect([title, content, authorNote].join('\n'));
  }

  function syncNovelIndex(novel) {
    const tags = db.tags.forNovel(novel.id).map((tag) => tag.name);
    db.novels.reindex(novel, tags);
  }

  function submitNovel(req, res, novel) {
    const tags = db.tags.forNovel(novel.id).map((tag) => tag.name);
    const inspection = inspectNovel(novel.title, novel.synopsis, tags);
    if (inspection.blocked) return badRequest(res, '作品信息包含违规内容，无法提交');
    const settings = db.getSettings();
    const status = settings.requireNovelApproval || inspection.needsReview ? 'pending' : 'approved';
    const updated = db.novels.setReviewStatus(novel.id, status);
    syncNovelIndex(updated);
    db.novels.recountChapters(novel.id);
    audit(db, req, {
      action: 'novel.submit', targetType: 'novel', targetId: novel.id,
      detail: { status, flaggedWords: inspection.words }
    });
    return res.json({
      novel: authorNovel(db.novels.findById(novel.id), { tags }),
      pending: status === 'pending',
      message: status === 'pending' ? '作品已提交审核' : '作品已发布'
    });
  }

  router.get('/overview', wrap(async (req, res) => {
    const userId = req.auth.user.id;
    const recent = db.novels.list({ authorId: userId, status: '', sort: 'updated', limit: 6, offset: 0 });
    const tags = db.tags.forNovels(recent.items.map((row) => row.id));
    return res.set('Cache-Control', 'no-store').json({
      summary: db.stats.authorSummary(userId),
      trend: db.stats.authorTrend(userId, 30),
      recentNovels: recent.items.map((row) => authorNovel(row, { tags: tags.get(row.id) || [] })),
      recentComments: db.comments.forAuthor(userId, { limit: 8, offset: 0 }).items.map((row) => comment(row))
    });
  }));

  router.get('/novels', wrap(async (req, res) => {
    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 20, maxSize: 50 });
    const status = oneOf(req.query.status, ['draft', 'pending', 'approved', 'rejected', 'removed'], '');
    const result = db.novels.list({
      authorId: req.auth.user.id,
      status,
      sort: oneOf(req.query.sort, ['latest', 'updated', 'hot', 'favorite', 'rating', 'words'], 'updated'),
      keyword: cleanLine(req.query.q) || undefined,
      limit: pageSize,
      offset
    });
    const tagMap = db.tags.forNovels(result.items.map((row) => row.id));
    return res.set('Cache-Control', 'no-store').json(
      paged(result, { page, pageSize }, (row) => authorNovel(row, { tags: tagMap.get(row.id) || [] }))
    );
  }));

  router.post('/novels', auth.csrf, limiters.write, wrap(async (req, res) => {
    const parsed = novelInput(req.body);
    if (!parsed.ok) return badRequest(res, parsed.error);
    const input = parsed.value;
    if (input.categoryId && !db.categories.findById(input.categoryId)) return badRequest(res, '分类不存在');
    const inspection = inspectNovel(input.title, input.synopsis, input.tags);
    if (inspection.blocked) return badRequest(res, '作品信息包含违规内容，无法保存');

    const novel = db.novels.create({
      title: input.title,
      slug: slugify(input.title, 'novel'),
      authorId: req.auth.user.id,
      penName: input.penName,
      synopsis: input.synopsis,
      categoryId: input.categoryId,
      reviewStatus: 'draft'
    });
    if (input.serialStatus) db.novels.update(novel.id, { serialStatus: input.serialStatus });
    const tags = db.tags.setForNovel(novel.id, input.tags);
    audit(db, req, { action: 'novel.create', targetType: 'novel', targetId: novel.id });
    return res.status(201).json({
      novel: authorNovel(db.novels.findById(novel.id), { tags: tags.map((tag) => tag.name) })
    });
  }));

  router.get('/novels/:id', wrap(async (req, res) => {
    const novel = managedNovel(req, res);
    if (!novel) return undefined;
    const chapters = db.chapters.listForNovel(novel.id, { status: null, limit: 3000 });
    return res.set('Cache-Control', 'no-store').json({
      novel: authorNovel(novel, { tags: db.tags.forNovel(novel.id).map((tag) => tag.name) }),
      chapters: chapters.items.map(chapterListItem),
      trend: db.stats.novelTrend(novel.id, 30)
    });
  }));

  router.patch('/novels/:id', auth.csrf, limiters.write, wrap(async (req, res) => {
    const novel = managedNovel(req, res);
    if (!novel) return undefined;
    if (novel.review_status === 'removed') return forbidden(res, '已下架作品需联系管理员处理');

    const parsed = novelInput(req.body, { partial: true });
    if (!parsed.ok) return badRequest(res, parsed.error);
    const patch = parsed.value;
    if (req.body?.categoryId !== undefined && patch.categoryId && !db.categories.findById(patch.categoryId)) {
      return badRequest(res, '分类不存在');
    }

    const title = patch.title ?? novel.title;
    const synopsis = patch.synopsis ?? novel.synopsis;
    const tagNames = patch.tags ?? db.tags.forNovel(novel.id).map((tag) => tag.name);
    const inspection = inspectNovel(title, synopsis, tagNames);
    if (inspection.blocked) return badRequest(res, '作品信息包含违规内容，无法保存');

    const updated = db.novels.update(novel.id, {
      title: patch.title,
      synopsis: patch.synopsis,
      penName: patch.penName,
      categoryId: req.body?.categoryId !== undefined ? patch.categoryId : undefined,
      serialStatus: patch.serialStatus
    });
    if (req.body?.tags !== undefined) db.tags.setForNovel(novel.id, tagNames);

    // 已发布作品的公开信息变更需重新审核；审核关闭时维持发布。
    let final = updated;
    if (novel.review_status === 'approved' &&
        (db.getSettings().requireNovelApproval || inspection.needsReview)) {
      final = db.novels.setReviewStatus(novel.id, 'pending', { note: '作者修改作品信息，等待复审' });
    }
    syncNovelIndex(final);
    audit(db, req, { action: 'novel.update', targetType: 'novel', targetId: novel.id });
    return res.json({
      novel: authorNovel(final, { tags: db.tags.forNovel(novel.id).map((tag) => tag.name) })
    });
  }));

  router.post('/novels/:id/submit', auth.csrf, limiters.write, wrap(async (req, res) => {
    const novel = managedNovel(req, res);
    if (!novel) return undefined;
    if (!['draft', 'rejected'].includes(novel.review_status)) {
      return badRequest(res, novel.review_status === 'pending' ? '作品已在审核中' : '当前状态无需重复提交');
    }
    return submitNovel(req, res, novel);
  }));

  router.delete('/novels/:id', auth.csrf, limiters.write, wrap(async (req, res) => {
    const novel = managedNovel(req, res);
    if (!novel) return undefined;
    if (novel.review_status === 'approved' && req.auth.user.role !== 'admin') {
      return forbidden(res, '已发布作品不能直接删除，请先联系管理员下架');
    }
    // 被管理员下架的作品是违规处置记录，作者不能自行销毁。
    if (novel.review_status === 'removed' && req.auth.user.role !== 'admin') {
      return forbidden(res, '已下架作品需联系管理员处理');
    }
    const oldCover = novel.cover_filename;
    db.novels.remove(novel.id);
    if (oldCover) await deleteCover(oldCover, coversDir);
    audit(db, req, { action: 'novel.delete', targetType: 'novel', targetId: novel.id, detail: { title: novel.title } });
    return res.json({ success: true });
  }));

  router.post('/novels/:id/cover', auth.csrf, limiters.write, wrap(async (req, res, next) => {
    const novel = managedNovel(req, res);
    if (!novel) return undefined;
    try {
      const upload = await parseCoverUpload(req, { maxFileSize: db.getSettings().coverMaxFileSize });
      const saved = await saveCover(upload, coversDir);
      const previous = novel.cover_filename;
      const updated = db.novels.update(novel.id, { coverFilename: saved.filename });
      if (previous) await deleteCover(previous, coversDir);
      audit(db, req, {
        action: 'novel.cover_update', targetType: 'novel', targetId: novel.id,
        detail: { width: upload.width, height: upload.height, size: upload.size }
      });
      return res.json({ coverUrl: `/covers/${saved.filename}`, novel: authorNovel(updated) });
    } catch (error) {
      if (error instanceof UploadError) {
        return res.status(error.status).json({ error: error.message, code: error.code });
      }
      return next(error);
    }
  }));

  router.delete('/novels/:id/cover', auth.csrf, limiters.write, wrap(async (req, res) => {
    const novel = managedNovel(req, res);
    if (!novel) return undefined;
    db.novels.update(novel.id, { coverFilename: '' });
    if (novel.cover_filename) await deleteCover(novel.cover_filename, coversDir);
    return res.json({ success: true, coverUrl: '' });
  }));

  router.get('/novels/:id/chapters', wrap(async (req, res) => {
    const novel = managedNovel(req, res);
    if (!novel) return undefined;
    const { page, pageSize, offset } = pagination(req.query, { defaultSize: 100, maxSize: 1000 });
    const result = db.chapters.listForNovel(novel.id, { status: null, limit: pageSize, offset });
    return res.set('Cache-Control', 'no-store').json({
      novel: { id: novel.id, title: novel.title, slug: novel.slug, reviewStatus: novel.review_status },
      ...paged(result, { page, pageSize }, chapterListItem)
    });
  }));

  router.post('/novels/:id/chapters', auth.csrf, limiters.write, wrap(async (req, res) => {
    const novel = managedNovel(req, res);
    if (!novel) return undefined;
    const settings = db.getSettings();
    const parsed = collect([
      ['title', requireLine(req.body?.title, { field: '章节标题', min: 1, max: 100 })],
      ['content', requireText(req.body?.content, { field: '章节正文', min: 1, max: settings.chapterMaxChars })],
      ['volumeTitle', optionalLine(req.body?.volumeTitle, { field: '分卷名', max: 60 })],
      ['authorNote', optionalText(req.body?.authorNote, { field: '作者说', max: 1000 })]
    ]);
    if (!parsed.ok) return badRequest(res, parsed.error);
    const inspection = inspectChapter(parsed.value.title, parsed.value.content, parsed.value.authorNote);
    if (inspection.blocked) return badRequest(res, '章节包含违规内容，无法保存');
    const chapter = db.chapters.create({
      novelId: novel.id,
      title: parsed.value.title,
      content: parsed.value.content,
      volumeTitle: parsed.value.volumeTitle,
      authorNote: parsed.value.authorNote,
      wordCount: countWords(parsed.value.content),
      reviewStatus: 'draft'
    });
    audit(db, req, { action: 'chapter.create', targetType: 'chapter', targetId: chapter.id, detail: { novelId: novel.id } });
    return res.status(201).json({ chapter: chapterDraft(chapter) });
  }));

  router.get('/chapters/:id', wrap(async (req, res) => {
    const managed = managedChapter(req, res);
    if (!managed) return undefined;
    return res.set('Cache-Control', 'no-store').json({
      chapter: chapterDraft(managed.chapter),
      novel: { id: managed.novel.id, title: managed.novel.title, slug: managed.novel.slug }
    });
  }));

  router.patch('/chapters/:id', auth.csrf, limiters.write, wrap(async (req, res) => {
    const managed = managedChapter(req, res);
    if (!managed) return undefined;
    if (managed.chapter.review_status === 'removed') return forbidden(res, '已下架章节需联系管理员处理');
    const settings = db.getSettings();
    const entries = [];
    if (req.body?.title !== undefined) entries.push(['title', requireLine(req.body.title, { field: '章节标题', max: 100 })]);
    if (req.body?.content !== undefined) entries.push(['content', requireText(req.body.content, { field: '章节正文', max: settings.chapterMaxChars })]);
    if (req.body?.volumeTitle !== undefined) entries.push(['volumeTitle', optionalLine(req.body.volumeTitle, { field: '分卷名', max: 60 })]);
    if (req.body?.authorNote !== undefined) entries.push(['authorNote', optionalText(req.body.authorNote, { field: '作者说', max: 1000 })]);
    const parsed = collect(entries);
    if (!parsed.ok) return badRequest(res, parsed.error);
    const patch = parsed.value;
    const title = patch.title ?? managed.chapter.title;
    const content = patch.content ?? managed.chapter.content;
    const authorNote = patch.authorNote ?? managed.chapter.author_note;
    const inspection = inspectChapter(title, content, authorNote);
    if (inspection.blocked) return badRequest(res, '章节包含违规内容，无法保存');
    if (patch.content !== undefined) patch.wordCount = countWords(patch.content);
    let chapter = db.chapters.update(managed.chapter.id, patch);
    if (managed.chapter.review_status === 'approved' &&
        (settings.requireChapterApproval || inspection.needsReview)) {
      chapter = db.chapters.setReviewStatus(chapter.id, 'pending', { note: '作者修改章节，等待复审' });
    }
    db.novels.recountChapters(managed.novel.id);
    audit(db, req, { action: 'chapter.update', targetType: 'chapter', targetId: chapter.id });
    return res.json({ chapter: chapterDraft(chapter) });
  }));

  router.post('/chapters/:id/submit', auth.csrf, limiters.write, wrap(async (req, res) => {
    const managed = managedChapter(req, res);
    if (!managed) return undefined;
    const { chapter, novel } = managed;
    if (!['draft', 'rejected'].includes(chapter.review_status)) {
      return badRequest(res, chapter.review_status === 'pending' ? '章节已在审核中' : '当前状态无需重复提交');
    }
    const settings = db.getSettings();
    if (Number(chapter.word_count) < settings.chapterMinWords) {
      return badRequest(res, `章节正文至少需要 ${settings.chapterMinWords} 字`);
    }
    const inspection = inspectChapter(chapter.title, chapter.content, chapter.author_note);
    if (inspection.blocked) return badRequest(res, '章节包含违规内容，无法提交');
    const status = settings.requireChapterApproval || inspection.needsReview ? 'pending' : 'approved';
    const updated = db.chapters.setReviewStatus(chapter.id, status);
    db.novels.recountChapters(novel.id);
    audit(db, req, {
      action: 'chapter.submit', targetType: 'chapter', targetId: chapter.id,
      detail: { status, flaggedWords: inspection.words }
    });
    return res.json({
      chapter: chapterDraft(updated),
      pending: status === 'pending',
      message: status === 'pending' ? '章节已提交审核' : '章节已发布'
    });
  }));

  router.post('/chapters/:id/reorder', auth.csrf, limiters.write, wrap(async (req, res) => {
    const managed = managedChapter(req, res);
    if (!managed) return undefined;
    const targetIndex = toInt(req.body?.indexNo, { min: 1, max: 100000 });
    if (targetIndex === null) return badRequest(res, '目标序号不合法');
    db.chapters.reorder(managed.novel.id, managed.chapter.id, targetIndex);
    return res.json({ success: true });
  }));

  router.delete('/chapters/:id', auth.csrf, limiters.write, wrap(async (req, res) => {
    const managed = managedChapter(req, res);
    if (!managed) return undefined;
    if (managed.chapter.review_status === 'approved' && req.auth.user.role !== 'admin') {
      return forbidden(res, '已发布章节不能直接删除，请先联系管理员下架');
    }
    if (managed.chapter.review_status === 'removed' && req.auth.user.role !== 'admin') {
      return forbidden(res, '已下架章节需联系管理员处理');
    }
    db.chapters.remove(managed.chapter.id);
    db.novels.recountChapters(managed.novel.id);
    audit(db, req, { action: 'chapter.delete', targetType: 'chapter', targetId: managed.chapter.id });
    return res.json({ success: true });
  }));

  router.get('/novels/:id/stats', wrap(async (req, res) => {
    const novel = managedNovel(req, res);
    if (!novel) return undefined;
    return res.set('Cache-Control', 'no-store').json({
      novel: authorNovel(novel),
      trend: db.stats.novelTrend(novel.id, toInt(req.query.days, { min: 7, max: 90, fallback: 30 })),
      ratingBreakdown: db.library.ratingBreakdown(novel.id),
      comments: db.comments.list({ novelId: novel.id, limit: 20, offset: 0 }).items.map((row) => comment(row))
    });
  }));

  return router;
};
