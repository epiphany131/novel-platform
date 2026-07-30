'use strict';

/**
 * 外部书源功能的安全与不落库契约。
 * 这里不打真实公网：内置源的网络稳定性属于浏览器/部署验收，
 * 单元测试只锁住清洗、SSRF、防缓存和路由行为。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { createTestContext, createMemoryDatabase, startHttpServer, TestClient, assertStatus } = require('./helpers');
const createSourceRoutes = require('../routes/sources');
const { sanitizeFragment, htmlToText, textToParagraphs } = require('../lib/sources/sanitize');
const {
  isBlockedAddress,
  parseAllowedUrl,
  SourceFetchError,
  detectCharset,
  normalizeCharset
} = require('../lib/sources/fetch');
const { SourceCache, createRegistry } = require('../lib/sources');
const {
  pickGutenbergTextUrl,
  parseBixiaSearch,
  parseBixiaDetail,
  parseBixiaChapter,
  bixia
} = require('../lib/sources/builtin');

function passThrough(_req, _res, next) { next(); }

function fakeSource({ unsupported = false } = {}) {
  const source = {
    id: 'fake',
    name: '测试公版源',
    homepage: 'https://example.org/',
    license: 'Public Domain',
    licenseUrl: 'https://example.org/license',
    attribution: '测试内容来自 example.org',
    custom: false,
    capabilities: { search: true, detail: true, chapter: !unsupported }
  };
  return {
    source,
    list: () => [{ ...source }],
    get: (id) => (id === 'fake' ? source : null),
    async search() {
      return {
        cached: false,
        items: [{
          sourceId: 'fake', bookId: 'book-1', title: '外部测试书', author: '佚名',
          excerpt: '只存在于内存里的摘要', originUrl: 'https://example.org/book-1', chapterCount: 1
        }]
      };
    },
    async detail() {
      return {
        cached: false,
        book: {
          sourceId: 'fake', bookId: 'book-1', title: '外部测试书', author: '佚名',
          excerpt: '只存在于内存里的简介', originUrl: 'https://example.org/book-1', chapterCount: 1
        },
        chapters: [{ indexNo: 1, title: '第一节', pageId: 'p1', originUrl: 'https://example.org/book-1/1' }]
      };
    },
    async chapter() {
      const detail = await this.detail();
      if (unsupported) {
        return {
          chapter: null,
          book: detail.book,
          chapters: detail.chapters,
          unsupported: '测试源不代理正文',
          readAt: 'https://example.org/book-1/1'
        };
      }
      return {
        cached: false,
        book: detail.book,
        chapters: detail.chapters,
        chapter: {
          indexNo: 1,
          title: '第一节',
          html: '<p>外部正文不会入库。</p>',
          wordCount: 9,
          originUrl: 'https://example.org/book-1/1'
        }
      };
    }
  };
}

async function sourceRouteContext(t, { enabled = true, unsupported = false } = {}) {
  const db = await createMemoryDatabase();
  db.saveSettings({ ...db.getSettings(), enableExternalSources: enabled });
  const app = express();
  app.use('/api', createSourceRoutes({
    db,
    sources: fakeSource({ unsupported }),
    limiters: { search: passThrough, read: passThrough }
  }));
  const http = await startHttpServer(app);
  const client = new TestClient(http.baseUrl);
  t.after(async () => { await http.close(); db.close(); });
  return { db, client };
}

function tableCount(db, table) {
  return Number(db.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total);
}

test('外部 HTML 清洗只保留安全正文结构', () => {
  const html = sanitizeFragment(`
    <script>alert(1)</script><style>body{display:none}</style>
    <h2 onclick="x()">标题</h2>
    第一段 <img src=x onerror=alert(1)> &lt;保留文本&gt;
    <p><strong style="color:red">粗体</strong><em onclick="x()">斜体</em><a href="javascript:alert(1)">链接文本</a></p>
    <blockquote cite="x">引用<br>第二行</blockquote><hr>
  `);
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('onerror'), false);
  assert.equal(html.includes('onclick'), false);
  assert.equal(html.includes('style='), false);
  assert.equal(html.includes('href='), false);
  assert.match(html, /<h2>标题<\/h2>/);
  assert.match(html, /<strong>粗体<\/strong>/);
  assert.match(html, /<em>斜体<\/em>/);
  assert.match(html, /<blockquote><p>引用<br>第二行<\/p><\/blockquote>/);
  assert.match(html, /<hr>/);
  assert.equal(htmlToText(html).includes('alert'), false);
});

test('纯文本切段会转义 HTML 并按空行生成段落', () => {
  const html = textToParagraphs('第一段 <b>不是标签</b>\n换行\n\n第二段 & 符号');
  assert.equal(html, '<p>第一段 &lt;b&gt;不是标签&lt;/b&gt;<br>换行</p>\n<p>第二段 &amp; 符号</p>');
});

test('书源 URL 校验拒绝内网、明文、跨主机与凭据', () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.0.5', '192.168.1.8', '169.254.169.254', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isBlockedAddress(address), true, `${address} 应被拦截`);
  }
  assert.equal(isBlockedAddress('93.184.216.34'), false);
  assert.equal(isBlockedAddress('2606:2800:220:1:248:1893:25c8:1946'), false);

  const allowed = ['example.org'];
  assert.equal(parseAllowedUrl('https://example.org/books?q=1', allowed).hostname, 'example.org');
  assert.throws(() => parseAllowedUrl('http://example.org/books', allowed), /HTTPS/);
  assert.throws(() => parseAllowedUrl('https://evil.example/books', allowed), /白名单/);
  assert.throws(() => parseAllowedUrl('https://user:pass@example.org/books', allowed), /凭据/);
});

test('SourceCache 同时执行 TTL 过期与 LRU 淘汰', () => {
  let now = 1_000;
  const cache = new SourceCache({ maxEntries: 2, now: () => now });
  cache.set('a', { value: 1 }, 100);
  cache.set('b', { value: 2 }, 100);
  assert.deepEqual(cache.get('a'), { value: 1 }); // a 被移到最近使用
  cache.set('c', { value: 3 }, 100);
  assert.equal(cache.get('b'), null, '最久未使用项应被淘汰');
  assert.deepEqual(cache.get('a'), { value: 1 });
  now += 101;
  assert.equal(cache.get('a'), null, '过期项应返回 null 并删除');
  assert.equal(cache.size, 1);
});

test('自配置书源固定不代理正文，只返回原站跳转指引', async () => {
  const registry = createRegistry({ custom: [{
    id: 'custom-test', name: '自配置测试源', hosts: ['example.org'],
    search: { url: 'https://example.org/search?q={query}', item: '<a href="([^"]+)">([^<]+)</a>', title: 2, link: 1 },
    detail: { chapterItem: '<a href="([^"]+)">([^<]+)</a>', title: 2, link: 1 }
  }] });
  const source = registry.get('custom-test');
  assert.equal(source.custom, true);
  assert.equal(source.proxyContent, false);
  assert.equal(source.capabilities.chapter, false);
  assert.equal(registry.list().find((item) => item.id === 'custom-test').capabilities.chapter, false);
});

test('Gutenberg 文本地址优先选择不跳转的 files/cache 路径', () => {
  const url = pickGutenbergTextUrl({
    'text/plain; charset=utf-8': 'https://www.gutenberg.org/ebooks/11.txt.utf-8',
    'text/plain; charset=us-ascii': 'https://www.gutenberg.org/files/11/11-0.txt'
  });
  assert.equal(url, 'https://www.gutenberg.org/files/11/11-0.txt');
});

test('书源编码识别兼容 GBK/GB2312/UTF-8 与 meta 声明', () => {
  assert.equal(normalizeCharset('GBK'), 'gb18030');
  assert.equal(normalizeCharset('gb2312'), 'gb18030');
  assert.equal(normalizeCharset('UTF8'), 'utf-8');
  assert.equal(detectCharset('text/html; charset=gbk', Buffer.from('<p>x</p>')), 'gbk');
  assert.equal(detectCharset('text/html', Buffer.from('<meta charset="gb2312"><p>x</p>')), 'gb2312');
});

test('笔下文学搜索、目录与分页正文解析只产生站内安全字段', () => {
  const searchHtml = `
    <dl><dt><a href="/b/94/94103/"><img src="x"></a></dt>
      <dd><h3><a href="/b/94/94103/">[都市]在火星修炼的我被祝融号曝光了</a></h3></dd>
      <dd>作者：<span>剑西来</span></dd>
    </dl>`;
  const items = parseBixiaSearch(searchHtml, 'https://www.bxwx9.org/search.php?q=x', 5);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, '在火星修炼的我被祝融号曝光了');
  assert.equal(items[0].author, '剑西来');
  assert.equal(items[0].bookId, 'https://www.bxwx9.org/b/94/94103/');

  const detailHtml = `
    <div class="book_info"><h1>测试作品</h1><div>作者：<a>测试作者</a></div>
      <div class="intro">简介内容</div>
    </div>
    <div class="book_list"><ul><li><a href="/b/1/2/3.html">第一章</a></li>
      <li><a href="/b/1/2/4.html">第二章</a></li></ul></div>`;
  const detail = parseBixiaDetail(detailHtml, 'https://www.bxwx9.org/b/1/2/');
  assert.equal(detail.book.title, '测试作品');
  assert.equal(detail.book.author, '测试作者');
  assert.equal(detail.chapters.length, 2);
  assert.equal(detail.chapters[1].indexNo, 2);

  const chapter = parseBixiaChapter(`
    <article><br>第一段<br><br>第(1/2)页<script>alert(1)</script></article>
    <a id="next1" href="/b/1/2/3_2.html">下一页</a>`);
  assert.equal(chapter.nextUrl, '/b/1/2/3_2.html');
  assert.equal(chapter.html.includes('第(1/2)页'), false);
  assert.equal(chapter.html.includes('<script'), false);
  assert.equal(bixia.capabilities.chapter, true);
});

test('书源功能默认关闭，接口不暴露源清单且具体访问返回 403', async (t) => {
  const ctx = await createTestContext(t);
  const list = await ctx.client.request('/api/sources');
  assertStatus(list, 200);
  assert.equal(list.json.enabled, false);
  assert.deepEqual(list.json.sources, []);
  assert.match(list.headers.get('cache-control') || '', /no-store/);

  const search = await ctx.client.request('/api/sources/wikisource/search?q=三国');
  assertStatus(search, 403);
  assert.equal(search.json.code, 'SOURCES_DISABLED');
});

test('书源路由开启后可读搜索、详情、正文且不会写入数据库', async (t) => {
  const { db, client } = await sourceRouteContext(t, { enabled: true });
  assert.equal(tableCount(db, 'novels'), 0);
  assert.equal(tableCount(db, 'chapters'), 0);

  const list = await client.request('/api/sources');
  assertStatus(list, 200);
  assert.equal(list.json.enabled, true);
  assert.equal(list.json.sources[0].id, 'fake');
  assert.match(list.headers.get('cache-control') || '', /no-store/);

  const search = await client.request('/api/sources/fake/search?q=外部');
  assertStatus(search, 200);
  assert.equal(search.json.items[0].title, '外部测试书');

  const detail = await client.request('/api/sources/fake/book?id=book-1');
  assertStatus(detail, 200);
  assert.equal(detail.json.book.title, '外部测试书');
  assert.equal(detail.json.chapters.length, 1);

  const chapter = await client.request('/api/sources/fake/chapter?id=book-1&index=1');
  assertStatus(chapter, 200);
  assert.equal(chapter.json.chapter.html, '<p>外部正文不会入库。</p>');
  assert.equal(chapter.json.neighbors.prev, null);
  assert.equal(chapter.json.neighbors.next, null);

  for (const table of ['novels', 'chapters', 'novel_search', 'chapter_search', 'bookshelf', 'reading_progress']) {
    assert.equal(tableCount(db, table), 0, `${table} 不应写入外部内容`);
  }
});

test('不代理正文的书源返回 422 和原站阅读地址，仍不落库', async (t) => {
  const { db, client } = await sourceRouteContext(t, { enabled: true, unsupported: true });
  const response = await client.request('/api/sources/fake/chapter?id=book-1&index=1');
  assertStatus(response, 422);
  assert.equal(response.json.code, 'SOURCE_UNSUPPORTED');
  assert.equal(response.json.readAt, 'https://example.org/book-1/1');
  assert.equal(tableCount(db, 'novels'), 0);
  assert.equal(tableCount(db, 'chapters'), 0);
});

test('书源错误会转成稳定错误码，不泄露内部异常', async (t) => {
  const db = await createMemoryDatabase();
  db.saveSettings({ ...db.getSettings(), enableExternalSources: true });
  const app = express();
  app.use('/api', createSourceRoutes({
    db,
    sources: {
      list: () => [],
      get: () => null,
      async search() { throw new SourceFetchError('上游拒绝访问', { code: 'SOURCE_UPSTREAM_DENIED', status: 502 }); }
    },
    limiters: { search: passThrough, read: passThrough }
  }));
  const http = await startHttpServer(app);
  const client = new TestClient(http.baseUrl);
  t.after(async () => { await http.close(); db.close(); });

  const response = await client.request('/api/sources/missing/search?q=x');
  assertStatus(response, 502);
  assert.equal(response.json.code, 'SOURCE_UPSTREAM_DENIED');
  assert.equal(response.text.includes('stack'), false);
});
