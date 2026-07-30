'use strict';

/**
 * 内置公版书源：中文维基文库与 Project Gutenberg。
 *
 * 选这两个是因为授权明确、可合法转分发：
 *  - 维基文库正文为 CC BY-SA 4.0，要求署名与相同方式共享，因此每处展示都带原文链接。
 *  - Gutenberg 收录的是美国已进入公有领域的作品。
 * 两者都提供正式 API，不需要爬 HTML 页面，也不必绕过任何访问限制。
 *
 * 每个适配器的形状：
 *   id / name / homepage / license / hosts / capabilities
 *   search(query, { limit })      → { items: [SourceBook] }
 *   detail(bookId)                → { book: SourceBook, chapters: [SourceChapter] }
 *   chapter(bookId, index)        → { chapter: { title, html, indexNo }, ... }
 *
 * SourceBook: { sourceId, bookId, title, author, excerpt, originUrl, chapterCount }
 * SourceChapter: { indexNo, title, originUrl }
 */

const { fetchJson, fetchText } = require('./fetch');
const { sanitizeFragment, htmlToText, excerpt, countWords } = require('./sanitize');

/* ------------------------------------------------------------------ *
 * 中文维基文库
 * ------------------------------------------------------------------ */

const WIKISOURCE_HOSTS = ['zh.wikisource.org'];
const WIKISOURCE_TIMEOUT_MS = 15000;
const WIKISOURCE_API = 'https://zh.wikisource.org/w/api.php';

/**
 * 维基页面地址。
 * 不能直接用 encodeURIComponent：分卷页面标题形如「三国演义/第一回」，
 * 斜杠被编码成 %2F 后就不再是子页面路径，链接会失效。
 */
function wikiUrl(pageTitle) {
  const encoded = String(pageTitle || '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `https://zh.wikisource.org/wiki/${encoded}`;
}

/** 维基文库把「作品」和「卷/章」都表示为页面，章节靠正文里的内链发现。 */
const wikisource = {
  id: 'wikisource',
  name: '中文维基文库',
  homepage: 'https://zh.wikisource.org/',
  license: 'CC BY-SA 4.0',
  licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/deed.zh',
  attribution: '内容来自中文维基文库，依 CC BY-SA 4.0 授权使用。',
  hosts: WIKISOURCE_HOSTS,
  capabilities: { search: true, detail: true, chapter: true },

  async search(query, { limit = 20 } = {}) {
    const url = new URL(WIKISOURCE_API);
    url.search = new URLSearchParams({
      action: 'query', list: 'search', srsearch: query,
      srlimit: String(Math.min(limit, 50)), srnamespace: '0',
      format: 'json', formatversion: '2', origin: '*'
    }).toString();

    const data = await fetchJson(url.href, { allowedHosts: WIKISOURCE_HOSTS, timeoutMs: WIKISOURCE_TIMEOUT_MS });
    const hits = data?.query?.search || [];
    return {
      items: hits.map((hit) => ({
        sourceId: 'wikisource',
        bookId: hit.title,
        title: hit.title,
        author: '',
        excerpt: excerpt(hit.snippet || '', 110),
        originUrl: wikiUrl(hit.title),
        chapterCount: null,
        wordCount: Number(hit.wordcount || 0)
      }))
    };
  },

  async detail(bookId) {
    const page = await wikisourcePage(bookId);
    const chapters = extractWikisourceChapters(page.rawHtml, bookId);

    return {
      book: {
        sourceId: 'wikisource',
        bookId,
        title: page.title,
        author: '',
        excerpt: excerpt(page.html, 200),
        originUrl: page.originUrl,
        chapterCount: chapters.length || 1,
        wordCount: countWords(page.html)
      },
      // 没有发现子页面时，把作品本身当作唯一一章。
      chapters: chapters.length ? chapters : [{
        indexNo: 1, title: page.title, originUrl: page.originUrl, pageId: bookId
      }]
    };
  },

  async chapter(bookId, indexNo) {
    const detail = await wikisource.detail(bookId);
    const target = detail.chapters.find((item) => item.indexNo === indexNo);
    if (!target) return null;

    const page = await wikisourcePage(target.pageId);
    return {
      chapter: {
        indexNo,
        title: target.title || page.title,
        html: page.html,
        wordCount: countWords(page.html),
        originUrl: page.originUrl
      },
      book: detail.book,
      chapters: detail.chapters
    };
  }
};

async function wikisourcePage(pageTitle) {
  const url = new URL(WIKISOURCE_API);
  url.search = new URLSearchParams({
    action: 'parse', page: pageTitle, prop: 'text',
    // 去掉编辑按钮一类的界面元素，只要正文。
    disableeditsection: '1', disabletoc: '1',
    format: 'json', formatversion: '2', origin: '*'
  }).toString();

  const data = await fetchJson(url.href, { allowedHosts: WIKISOURCE_HOSTS });
  if (data?.error) return null;
  const rawHtml = data?.parse?.text || '';
  if (!rawHtml) return null;

  return {
    title: data.parse.title || pageTitle,
    rawHtml,
    html: sanitizeFragment(stripWikisourceChrome(rawHtml)),
    originUrl: wikiUrl(pageTitle)
  };
}

/** 剥掉维基特有的导航框、消歧义提示、脚注区，避免它们混进正文。 */
function stripWikisourceChrome(html) {
  return String(html || '')
    .replace(/<table[\s\S]*?<\/table>/gi, ' ')
    .replace(/<div class="(?:navbox|noprint|dablink|hatnote|reflist|catlinks|mw-references-wrap)[\s\S]*?<\/div>/gi, ' ')
    .replace(/<sup class="reference[\s\S]*?<\/sup>/gi, '')
    .replace(/<span class="mw-editsection[\s\S]*?<\/span>/gi, '');
}

/**
 * 从作品页正文里提取子页面链接作为章节。
 * 维基文库的分卷普遍写成 /wiki/作品名/第一回 这种子页面。
 */
function extractWikisourceChapters(rawHtml, bookId) {
  const prefix = `/wiki/${encodeURI(bookId).replace(/'/g, '%27')}/`;
  const seen = new Set();
  const chapters = [];
  for (const match of String(rawHtml || '').matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = match[1];
    if (!href.startsWith('/wiki/')) continue;
    if (!href.startsWith(prefix)) continue;
    if (/[?#]/.test(href)) continue;
    let pageId;
    try {
      pageId = decodeURIComponent(href.slice('/wiki/'.length));
    } catch {
      continue;
    }
    if (seen.has(pageId)) continue;
    seen.add(pageId);
    const title = htmlToText(match[2]).trim() || pageId.split('/').pop();
    chapters.push({
      indexNo: chapters.length + 1,
      title,
      pageId,
      originUrl: wikiUrl(pageId)
    });
    if (chapters.length >= 2000) break;
  }
  return chapters;
}

/* ------------------------------------------------------------------ *
 * Project Gutenberg（经 Gutendex API 检索，正文取自 gutenberg.org）
 * ------------------------------------------------------------------ */

const GUTENBERG_HOSTS = ['gutendex.com', 'www.gutenberg.org', 'gutenberg.org'];

const gutenberg = {
  id: 'gutenberg',
  name: 'Project Gutenberg',
  homepage: 'https://www.gutenberg.org/',
  license: '公有领域（美国）',
  licenseUrl: 'https://www.gutenberg.org/policy/permission.html',
  attribution: '内容来自 Project Gutenberg，在美国属公有领域。',
  hosts: GUTENBERG_HOSTS,
  capabilities: { search: true, detail: true, chapter: true },

  async search(query, { limit = 20 } = {}) {
    // Gutendex 对无尾斜杠路径返回 301；取规范 URL，避免安全层拒绝跳转。
    const url = new URL('https://gutendex.com/books/');
    url.search = new URLSearchParams({ search: query, page_size: String(Math.min(limit, 32)) }).toString();

    const data = await fetchJson(url.href, { allowedHosts: GUTENBERG_HOSTS });
    return {
      items: (data?.results || []).map((row) => ({
        sourceId: 'gutenberg',
        bookId: String(row.id),
        title: row.title || `#${row.id}`,
        author: (row.authors || []).map((a) => a.name).join('、'),
        excerpt: (row.subjects || []).slice(0, 3).join(' · '),
        originUrl: `https://www.gutenberg.org/ebooks/${row.id}`,
        chapterCount: null,
        languages: row.languages || []
      }))
    };
  },

  async detail(bookId) {
    const meta = await fetchJson(`https://gutendex.com/books/${encodeURIComponent(bookId)}/`, {
      allowedHosts: GUTENBERG_HOSTS
    });
    if (!meta?.id) return null;

    // Gutenberg 是整本书一个文件，没有章节接口；本站按固定字数分页呈现。
    return {
      book: {
        sourceId: 'gutenberg',
        bookId: String(meta.id),
        title: meta.title || `#${meta.id}`,
        author: (meta.authors || []).map((a) => a.name).join('、'),
        excerpt: (meta.subjects || []).slice(0, 4).join(' · '),
        originUrl: `https://www.gutenberg.org/ebooks/${meta.id}`,
        chapterCount: null,
        languages: meta.languages || []
      },
      chapters: null,
      // 正文地址由 detail 给出，chapter() 复用，避免重复请求元数据。
      textUrl: pickGutenbergTextUrl(meta.formats)
    };
  },

  async chapter(bookId, indexNo) {
    const detail = await gutenberg.detail(bookId);
    if (!detail) return null;
    if (!detail.textUrl) {
      return { chapter: null, book: detail.book, chapters: [], unsupported: '该作品没有可用的纯文本版本' };
    }

    const raw = await fetchText(detail.textUrl, {
      allowedHosts: GUTENBERG_HOSTS,
      maxBytes: 4 * 1024 * 1024,
      accept: 'text/plain'
    });
    const body = stripGutenbergBoilerplate(raw.text);
    const pages = paginatePlainText(body);
    const page = pages[indexNo - 1];
    if (!page) return null;

    const chapters = pages.map((_, i) => ({
      indexNo: i + 1,
      title: `第 ${i + 1} 部分`,
      originUrl: detail.book.originUrl
    }));

    return {
      chapter: {
        indexNo,
        title: `第 ${indexNo} 部分`,
        html: sanitizeFragment(page.replace(/\n{2,}/g, '</p><p>').replace(/^/, '<p>').concat('</p>')),
        wordCount: countWords(page),
        originUrl: detail.book.originUrl
      },
      book: { ...detail.book, chapterCount: pages.length },
      chapters
    };
  }
};

/* ------------------------------------------------------------------ *
 * 笔下文学网（笔趣阁风格的 HTML 书源）
 *
 * 该站没有稳定的公开 API，适配器只依赖公开的搜索、作品页和章节页。
 * 域名通过 BIXIA_HOST 可替换，适合镜像更换时在本地部署中调整。
 * ------------------------------------------------------------------ */

const BIXIA_HOST = normalizeConfiguredHost(process.env.BIXIA_HOST || 'www.bxwx9.org');
const BIXIA_HOSTS = [BIXIA_HOST];
const BIXIA_BASE = `https://${BIXIA_HOST}`;
const BIXIA_TIMEOUT_MS = 12000;
const BIXIA_MAX_BYTES = 2 * 1024 * 1024;

const bixia = {
  id: 'bixia',
  name: '笔下文学网',
  homepage: `${BIXIA_BASE}/`,
  license: '由部署方自行确认',
  licenseUrl: '',
  attribution: `目录与正文来自 ${BIXIA_HOST}，请由部署方确认内容授权并保留原文链接。`,
  hosts: BIXIA_HOSTS,
  custom: false,
  proxyContent: true,
  capabilities: { search: true, detail: true, chapter: true },

  async search(query, { limit = 20 } = {}) {
    const url = `${BIXIA_BASE}/search.php?q=${encodeURIComponent(query)}&p=1`;
    const page = await fetchText(url, {
      allowedHosts: BIXIA_HOSTS,
      timeoutMs: BIXIA_TIMEOUT_MS,
      maxBytes: BIXIA_MAX_BYTES,
      accept: 'text/html'
    });
    return { items: parseBixiaSearch(page.text, page.url, limit) };
  },

  async detail(bookId) {
    const page = await fetchText(bookId, {
      allowedHosts: BIXIA_HOSTS,
      timeoutMs: BIXIA_TIMEOUT_MS,
      maxBytes: BIXIA_MAX_BYTES,
      accept: 'text/html'
    });
    return parseBixiaDetail(page.text, page.url);
  },

  async chapter(bookId, indexNo) {
    const detail = await this.detail(bookId);
    if (!detail) return null;
    const target = detail.chapters.find((item) => item.indexNo === indexNo);
    if (!target) return null;

    const pages = [];
    const seen = new Set();
    let pageUrl = target.pageId;
    for (let pageNo = 0; pageNo < 12 && pageUrl && !seen.has(pageUrl); pageNo += 1) {
      seen.add(pageUrl);
      const page = await fetchText(pageUrl, {
        allowedHosts: BIXIA_HOSTS,
        timeoutMs: BIXIA_TIMEOUT_MS,
        maxBytes: BIXIA_MAX_BYTES,
        accept: 'text/html'
      });
      const article = parseBixiaChapter(page.text);
      if (!article) break;
      pages.push(article.html);
      const next = absolutizeBixia(article.nextUrl, page.url);
      pageUrl = next && isSameChapterPage(next, target.pageId) ? next : null;
    }

    if (!pages.length) return null;
    const html = sanitizeFragment(pages.join('\n'));
    return {
      chapter: {
        indexNo,
        title: target.title,
        html,
        wordCount: countWords(html),
        originUrl: target.originUrl
      },
      book: { ...detail.book, chapterCount: detail.chapters.length },
      chapters: detail.chapters
    };
  }
};

function normalizeConfiguredHost(value) {
  const raw = String(value || '').trim().replace(/^https?:\/\//i, '').split('/')[0];
  if (!/^[a-z0-9.-]+$/i.test(raw) || raw.includes('..')) return 'www.bxwx9.org';
  return raw.toLowerCase();
}

function absolutizeBixia(link, baseUrl) {
  if (!link) return null;
  try { return new URL(link, baseUrl).href; } catch { return null; }
}

function cleanBixiaTitle(value) {
  return htmlToText(value).replace(/^\s*\[[^\]]+\]\s*/, '').trim();
}

function parseBixiaSearch(html, baseUrl, limit = 20) {
  const items = [];
  for (const match of String(html || '').matchAll(/<dl\b[\s\S]*?<\/dl>/gi)) {
    const block = match[0];
    const link = block.match(/<dt\b[\s\S]*?<a\b[^>]*href=["']([^"']+)["']/i)?.[1];
    const title = cleanBixiaTitle(block.match(/<h3\b[^>]*>[\s\S]*?<a\b[^>]*>([\s\S]*?)<\/a>/i)?.[1] || '');
    const author = htmlToText(block.match(/作者\s*[：:]\s*(?:<[^>]+>)*([\s\S]*?)(?:<\/span>|<\/dd>)/i)?.[1] || '').trim();
    if (!link || !title) continue;
    const originUrl = absolutizeBixia(link, baseUrl);
    if (!originUrl) continue;
    items.push({
      sourceId: 'bixia',
      bookId: originUrl,
      title,
      author,
      excerpt: excerpt(block, 180),
      originUrl,
      chapterCount: null
    });
    if (items.length >= Math.min(Number(limit) || 20, 30)) break;
  }
  return items;
}

function parseBixiaDetail(html, baseUrl) {
  const source = String(html || '');
  const title = htmlToText(source.match(/<div\b[^>]*class=["'][^"']*book_info[^"']*["'][\s\S]*?<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ||
    source.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '').trim();
  if (!title) return null;
  const author = htmlToText(source.match(/作者\s*[：:]\s*<[^>]*>([\s\S]*?)<\/[^>]+>/i)?.[1] || '').trim();
  const intro = source.match(/<div\b[^>]*class=["'][^"']*intro[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || '';
  const chapters = [];
  const list = source.match(/<div\b[^>]*class=["'][^"']*\bbook_list\b[^"']*["'][\s\S]*?<\/ul>/i)?.[0] || '';
  for (const match of list.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const pageId = absolutizeBixia(match[1], baseUrl);
    const chapterTitle = htmlToText(match[2]).trim();
    if (!pageId || !chapterTitle || !/\.html(?:$|[?#])/i.test(pageId)) continue;
    if (chapters.some((item) => item.pageId === pageId)) continue;
    chapters.push({ indexNo: chapters.length + 1, title: chapterTitle, pageId, originUrl: pageId });
    if (chapters.length >= 3000) break;
  }
  return {
    book: {
      sourceId: 'bixia',
      bookId: baseUrl,
      title,
      author,
      excerpt: excerpt(intro, 220),
      originUrl: baseUrl,
      chapterCount: chapters.length
    },
    chapters
  };
}

function parseBixiaChapter(html) {
  const source = String(html || '');
  const article = source.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1];
  if (!article) return null;
  const cleaned = article
    .replace(/第\s*\(\s*\d+\s*\/\s*\d+\s*\)\s*页/gi, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '');
  const nextUrl = source.match(/id=["']next1["'][^>]*href=["']([^"']+)["']/i)?.[1] || '';
  return { html: cleaned, nextUrl };
}

function isSameChapterPage(nextUrl, firstUrl) {
  try {
    const next = new URL(nextUrl);
    const first = new URL(firstUrl);
    if (next.origin !== first.origin) return false;
    const nextPath = next.pathname.replace(/_\d+(?=\.html$)/i, '');
    const firstPath = first.pathname.replace(/_\d+(?=\.html$)/i, '');
    return nextPath === firstPath;
  } catch {
    return false;
  }
}

/** 优先取不会跳转的无压缩纯文本。 */
function pickGutenbergTextUrl(formats = {}) {
  const candidates = [
    'text/plain; charset=utf-8',
    'text/plain; charset=us-ascii',
    'text/plain'
  ];
  const urls = [];
  for (const key of candidates) {
    const url = formats[key];
    if (typeof url === 'string') urls.push(url);
  }
  for (const [key, url] of Object.entries(formats)) {
    if (key.startsWith('text/plain') && typeof url === 'string') urls.push(url);
  }
  const unique = [...new Set(urls)].filter((url) => url.startsWith('https://') && !url.endsWith('.zip'));

  // www.gutenberg.org/ebooks/*.txt 常返回 302；安全层不会跟随跳转，
  // 因此优先取 files/ 或 cache/ 下的规范文本地址。
  return unique.find((url) => /\/files\/|\/cache\/epub\//.test(url)) ||
    unique.find((url) => !/\/ebooks\//.test(url)) ||
    null;
}

/** 去掉 Gutenberg 文件头尾的授权声明，只留作品正文。 */
function stripGutenbergBoilerplate(text) {
  const source = String(text || '');
  const startMatch = source.match(/\*\*\*\s*START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^*]*\*\*\*/i);
  const endMatch = source.match(/\*\*\*\s*END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^*]*\*\*\*/i);
  let body = source;
  if (startMatch) body = body.slice(startMatch.index + startMatch[0].length);
  if (endMatch) {
    const endIndex = body.indexOf(endMatch[0]);
    if (endIndex > 0) body = body.slice(0, endIndex);
  }
  return body.replace(/\r\n/g, '\n').trim();
}

/** 按段落聚合到目标字符数，保证不在段落中间截断。 */
function paginatePlainText(text, { targetChars = 12000 } = {}) {
  const paragraphs = String(text || '').split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const pages = [];
  let buffer = [];
  let size = 0;
  for (const paragraph of paragraphs) {
    buffer.push(paragraph);
    size += paragraph.length;
    if (size >= targetChars) {
      pages.push(buffer.join('\n\n'));
      buffer = [];
      size = 0;
    }
  }
  if (buffer.length) pages.push(buffer.join('\n\n'));
  return pages.length ? pages : [''];
}

const BUILTIN_SOURCES = [wikisource, gutenberg, bixia];

module.exports = {
  BUILTIN_SOURCES,
  wikisource,
  gutenberg,
  bixia,
  // 导出内部函数供测试直接验证解析逻辑，不必发真实请求。
  extractWikisourceChapters,
  stripWikisourceChrome,
  stripGutenbergBoilerplate,
  paginatePlainText,
  pickGutenbergTextUrl,
  parseBixiaSearch,
  parseBixiaDetail,
  parseBixiaChapter
};
