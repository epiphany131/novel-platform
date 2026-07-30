'use strict';

/**
 * 书源：外部公版作品的浏览与阅读。
 *
 * 与站内作品的关键差别：这里的任何数据都不写数据库，只走内存缓存。
 * 因此接口全部只读，没有收藏、评分、评论；阅读进度由前端存 localStorage。
 *
 * 所有响应都带 Cache-Control: no-store —— 外部内容的授权状态可能变化，
 * 也不希望 Service Worker 或中间代理把它留在客户端。
 */

const express = require('express');
const { cleanLine, toInt } = require('../lib/validate');
const { wrap, badRequest, notFound, fail } = require('../lib/http');
const { SourceFetchError } = require('../lib/sources/fetch');

const MAX_QUERY_CHARS = 60;
const MAX_BOOK_ID_CHARS = 400;

module.exports = function createSourceRoutes({ db, sources, limiters }) {
  const router = express.Router();

  /** 书源功能可以在后台整体关掉；关掉后所有接口都返回 403。 */
  function ensureEnabled(res) {
    if (!db.getSettings().enableExternalSources) {
      fail(res, 403, '站点未开启外部书源', 'SOURCES_DISABLED');
      return false;
    }
    return true;
  }

  /** 把适配层抛出的错误翻译成 HTTP 响应，不泄露内部细节。 */
  function handleSourceError(res, error) {
    if (error instanceof SourceFetchError) {
      return fail(res, error.status || 502, error.message, error.code);
    }
    throw error;
  }

  /* ---------- 书源清单 ---------- */
  router.get('/sources', wrap(async (req, res) => {
    const settings = db.getSettings();
    res.set('Cache-Control', 'no-store').json({
      enabled: Boolean(settings.enableExternalSources),
      notice: '以下内容来自站外公版书源，不属于本站作者的原创作品，也不会存入本站数据库。',
      sources: settings.enableExternalSources ? sources.list() : []
    });
  }));

  /* ---------- 搜索 ---------- */
  router.get('/sources/:sourceId/search', limiters.search, wrap(async (req, res) => {
    if (!ensureEnabled(res)) return undefined;

    const sourceId = cleanLine(req.params.sourceId);
    const query = cleanLine(req.query.q);
    if (!query) return badRequest(res, '请输入搜索关键词');
    if (query.length > MAX_QUERY_CHARS) return badRequest(res, `关键词不能超过 ${MAX_QUERY_CHARS} 个字符`);
    const limit = toInt(req.query.limit, { min: 1, max: 30, fallback: 20 });

    try {
      const result = await sources.search(sourceId, query, { limit });
      return res.set('Cache-Control', 'no-store').json({
        query,
        source: publicSource(sources.get(sourceId)),
        items: result?.items || [],
        cached: Boolean(result?.cached)
      });
    } catch (error) {
      return handleSourceError(res, error);
    }
  }));

  /* ---------- 作品详情与目录 ---------- */
  router.get('/sources/:sourceId/book', limiters.read, wrap(async (req, res) => {
    if (!ensureEnabled(res)) return undefined;

    const sourceId = cleanLine(req.params.sourceId);
    const bookId = cleanLine(req.query.id);
    if (!bookId) return badRequest(res, '缺少作品标识');
    if (bookId.length > MAX_BOOK_ID_CHARS) return badRequest(res, '作品标识过长');

    try {
      const result = await sources.detail(sourceId, bookId);
      if (!result?.book) return notFound(res, '未能在该书源找到这部作品');
      return res.set('Cache-Control', 'no-store').json({
        source: publicSource(sources.get(sourceId)),
        book: result.book,
        // Gutenberg 这类整本书没有目录，章节表要等取正文时才知道，返回 null 让前端自己处理。
        chapters: result.chapters || null,
        cached: Boolean(result.cached)
      });
    } catch (error) {
      return handleSourceError(res, error);
    }
  }));

  /* ---------- 章节正文 ---------- */
  router.get('/sources/:sourceId/chapter', limiters.read, wrap(async (req, res) => {
    if (!ensureEnabled(res)) return undefined;

    const sourceId = cleanLine(req.params.sourceId);
    const bookId = cleanLine(req.query.id);
    const indexNo = toInt(req.query.index, { min: 1, max: 20000 });
    if (!bookId) return badRequest(res, '缺少作品标识');
    if (indexNo === null) return badRequest(res, '章节序号不正确');

    try {
      const result = await sources.chapter(sourceId, bookId, indexNo);
      if (!result) return notFound(res, '未能取到该章节');
      if (!result.chapter) {
        // 自配置源只给目录，正文要读者自己去原站；带上地址让前端能给出跳转按钮。
        return res.status(422).set('Cache-Control', 'no-store').json({
          error: result.unsupported || '该作品无法在站内阅读',
          code: 'SOURCE_UNSUPPORTED',
          readAt: result.readAt || result.book?.originUrl || '',
          source: publicSource(sources.get(sourceId)),
          book: result.book || null
        });
      }

      const source = sources.get(sourceId);
      const chapters = result.chapters || [];
      const position = chapters.findIndex((item) => item.indexNo === indexNo);
      return res.set('Cache-Control', 'no-store').json({
        source: publicSource(source),
        book: result.book,
        chapter: result.chapter,
        chapterCount: chapters.length || null,
        neighbors: {
          prev: position > 0 ? chapters[position - 1].indexNo : null,
          next: position >= 0 && position < chapters.length - 1 ? chapters[position + 1].indexNo : null
        },
        cached: Boolean(result.cached)
      });
    } catch (error) {
      return handleSourceError(res, error);
    }
  }));

  return router;
};

/** 只把展示与署名需要的字段发给前端。 */
function publicSource(source) {
  if (!source) return null;
  return {
    id: source.id,
    name: source.name,
    homepage: source.homepage,
    license: source.license,
    licenseUrl: source.licenseUrl || '',
    attribution: source.attribution,
    custom: Boolean(source.custom)
  };
}
