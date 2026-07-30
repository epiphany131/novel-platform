'use strict';

/**
 * 书源注册表：内置公版源 + 部署方自配置源，外加一层内存缓存。
 *
 * 「不落库」是这个功能的硬约束：外部作品的标题、目录、正文都只进内存缓存，
 * 进程重启即消失，数据库里没有任何一行外部内容。因此：
 *   - 书架无法收藏外部作品（收藏表是 novel_id 外键）；
 *   - 外部内容不进 FTS5 索引，也不出现在站内搜索、榜单、首页精选里；
 *   - 阅读进度只存在浏览器 localStorage 里，由前端负责。
 *
 * 缓存是有界的 LRU + TTL：书源是别人的服务器，既要少打扰对方，
 * 也不能让缓存无限增长把进程内存吃光。
 */

const { BUILTIN_SOURCES } = require('./builtin');
const { fetchText, SourceFetchError } = require('./fetch');
const { htmlToText, excerpt } = require('./sanitize');

/** 搜索结果缓存 10 分钟，目录与正文 30 分钟：正文基本不变，搜索要更快反映新增。 */
const TTL = { search: 10 * 60 * 1000, detail: 30 * 60 * 1000, chapter: 30 * 60 * 1000 };
const MAX_ENTRIES = 400;

class SourceCache {
  constructor({ maxEntries = MAX_ENTRIES, now = Date.now } = {}) {
    this.map = new Map();
    this.maxEntries = maxEntries;
    this.now = now;
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= this.now()) {
      this.map.delete(key);
      return null;
    }
    // 命中后移到末尾，实现 LRU。
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key, value, ttl) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, expiresAt: this.now() + ttl });
    while (this.map.size > this.maxEntries) {
      this.map.delete(this.map.keys().next().value);
    }
  }

  clear() { this.map.clear(); }

  get size() { return this.map.size; }
}

/**
 * 自配置书源：用一组正则从 HTML 里取内容。
 *
 * 刻意不支持 CSS 选择器或 XPath —— 那需要引入 DOM 解析依赖，
 * 而本项目的约束是零新增依赖。正则够用，且规则由部署方自己填，
 * 出错只影响他自己的实例。
 *
 * 重要限制：自配置源**只取目录与元数据，不代理正文**。
 * 内置的两个源授权明确（维基文库 CC BY-SA、Gutenberg 公有领域），可以合法转分发；
 * 而任意第三方站点的授权状态无法由代码判断，把正文剥离原站语境后从本站域名发出，
 * 与提供一个跳转链接是两种完全不同的处境。因此 chapter() 一律返回跳转指引，
 * 由读者到原站阅读。要接什么站、承担什么责任，由部署方在配置里自行决定。
 *
 * 规则形状：
 * {
 *   id, name, homepage, hosts: ['example.com'],
 *   search: { url: 'https://example.com/s?k={query}', item: '正则', title: 1, link: 2 },
 *   detail: { chapterItem: '正则', title: 1, link: 2, bookTitle: '正则', author: '正则' }
 * }
 */
function createCustomSource(config) {
  const id = String(config.id || '').trim();
  const hosts = (config.hosts || []).map((h) => String(h).toLowerCase());
  if (!id || !hosts.length) throw new TypeError('自配置书源必须提供 id 与 hosts');

  const compile = (pattern) => (pattern ? new RegExp(pattern, 'gi') : null);

  return {
    id,
    name: config.name || id,
    homepage: config.homepage || `https://${hosts[0]}/`,
    license: config.license || '由部署方自行确认',
    licenseUrl: config.licenseUrl || '',
    attribution: config.attribution || `目录信息来自 ${config.name || hosts[0]}，正文请前往原站阅读，版权归原站与原作者所有。`,
    hosts,
    custom: true,
    /* 正文能力固定为 false：自配置源不代理正文。 */
    proxyContent: false,
    capabilities: {
      search: Boolean(config.search?.url && config.search?.item),
      detail: Boolean(config.detail?.chapterItem),
      // 自配置源不代理正文，因此这里恒为 false，与规则里写了什么无关。
      chapter: false
    },

    async search(query, { limit = 20 } = {}) {
      const target = String(config.search.url).replace('{query}', encodeURIComponent(query));
      const page = await fetchText(target, { allowedHosts: hosts });
      const items = [];
      for (const match of page.text.matchAll(compile(config.search.item))) {
        const title = htmlToText(match[config.search.title ?? 1] || '').trim();
        const link = (match[config.search.link ?? 2] || '').trim();
        if (!title || !link) continue;
        items.push({
          sourceId: id,
          bookId: absolutize(link, page.url),
          title,
          author: htmlToText(match[config.search.author] || '').trim(),
          excerpt: '',
          originUrl: absolutize(link, page.url),
          chapterCount: null
        });
        if (items.length >= limit) break;
      }
      return { items };
    },

    async detail(bookId) {
      const page = await fetchText(bookId, { allowedHosts: hosts });
      const chapters = [];
      for (const match of page.text.matchAll(compile(config.detail.chapterItem))) {
        const title = htmlToText(match[config.detail.title ?? 1] || '').trim();
        const link = (match[config.detail.link ?? 2] || '').trim();
        if (!title || !link) continue;
        chapters.push({
          indexNo: chapters.length + 1,
          title,
          pageId: absolutize(link, page.url),
          originUrl: absolutize(link, page.url)
        });
        if (chapters.length >= 3000) break;
      }
      return {
        book: {
          sourceId: id,
          bookId,
          title: extractFirst(page.text, config.detail.bookTitle) || bookId,
          author: extractFirst(page.text, config.detail.author) || '',
          excerpt: excerpt(extractFirst(page.text, config.detail.synopsis) || '', 180),
          originUrl: page.url,
          chapterCount: chapters.length
        },
        chapters
      };
    },

    /**
     * 自配置源不代理正文。返回跳转指引而不是内容，
     * 由路由层翻译成 422 + 原文链接，前端据此提示读者前往原站。
     */
    async chapter(bookId, indexNo) {
      const detail = await this.detail(bookId);
      const target = detail.chapters.find((item) => item.indexNo === indexNo);
      if (!target) return null;
      return {
        chapter: null,
        book: detail.book,
        chapters: detail.chapters,
        unsupported: '自配置书源仅提供目录，正文请前往原站阅读',
        readAt: target.originUrl
      };
    }
  };
}

/** 用一条正则取第一个捕获组。 */
function extractFirst(text, pattern, group = 1) {
  if (!pattern) return '';
  const match = new RegExp(pattern, 'i').exec(text);
  return match ? htmlToText(match[group] || '').trim() : '';
}

/** 相对链接补全为绝对地址；协议与主机由 fetchText 再次校验。 */
function absolutize(link, baseUrl) {
  try {
    return new URL(link, baseUrl).href;
  } catch {
    return link;
  }
}

/**
 * 书源注册表。
 * @param {object} options
 * @param {Array} [options.custom] 自配置书源规则
 */
function createRegistry({ custom = [], cache = new SourceCache() } = {}) {
  const sources = new Map();
  for (const source of BUILTIN_SOURCES) sources.set(source.id, source);
  for (const config of custom) {
    try {
      const source = createCustomSource(config);
      sources.set(source.id, source);
    } catch (error) {
      console.error('[sources] 忽略无效的自配置书源：', error.message);
    }
  }

  function list() {
    return [...sources.values()].map((source) => ({
      id: source.id,
      name: source.name,
      homepage: source.homepage,
      license: source.license,
      licenseUrl: source.licenseUrl || '',
      attribution: source.attribution,
      custom: Boolean(source.custom),
      capabilities: source.capabilities
    }));
  }

  function get(id) {
    return sources.get(String(id || '')) || null;
  }

  /** 带缓存地调用适配器，失败不缓存。 */
  async function cached(kind, key, loader) {
    const cacheKey = `${kind}:${key}`;
    const hit = cache.get(cacheKey);
    if (hit) return { ...hit, cached: true };
    const value = await loader();
    if (value) cache.set(cacheKey, value, TTL[kind]);
    return value ? { ...value, cached: false } : value;
  }

  async function search(sourceId, query, options = {}) {
    const source = get(sourceId);
    if (!source) throw new SourceFetchError('书源不存在', { code: 'SOURCE_NOT_FOUND', status: 404 });
    if (!source.capabilities.search) {
      throw new SourceFetchError('该书源不支持搜索', { code: 'SOURCE_NO_SEARCH', status: 400 });
    }
    return cached('search', `${sourceId}|${query}|${options.limit || 20}`, () => source.search(query, options));
  }

  async function detail(sourceId, bookId) {
    const source = get(sourceId);
    if (!source) throw new SourceFetchError('书源不存在', { code: 'SOURCE_NOT_FOUND', status: 404 });
    return cached('detail', `${sourceId}|${bookId}`, () => source.detail(bookId));
  }

  async function chapter(sourceId, bookId, indexNo) {
    const source = get(sourceId);
    if (!source) throw new SourceFetchError('书源不存在', { code: 'SOURCE_NOT_FOUND', status: 404 });
    return cached('chapter', `${sourceId}|${bookId}|${indexNo}`, () => source.chapter(bookId, indexNo));
  }

  return { list, get, search, detail, chapter, cache, size: () => sources.size };
}

module.exports = { createRegistry, createCustomSource, SourceCache, TTL, absolutize, extractFirst };
