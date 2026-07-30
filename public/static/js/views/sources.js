import { api } from '../api.js';
import {
  h, trustedHtml, formatNumber, emptyState, field, formValues,
  queryString, pageHead
} from '../ui.js';

/*
 * 外部书源视图。
 *
 * 与站内作品刻意保持视觉区分：每张卡片、每个详情页、每页正文都带来源站名与原文链接。
 * 这既是 CC BY-SA 的署名要求，也让读者一眼分清哪些是本站作者的原创。
 *
 * 这里的内容不入库，因此没有收藏、评分、评论；阅读进度存 localStorage。
 */

function shell(...children) { return h('div', { className: 'page-shell' }, ...children); }

const PROGRESS_KEY = 'novel.sources.progress';

/** 外部阅读进度只存本地：服务端没有这些作品的记录。 */
function loadProgress() {
  try { return JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}'); } catch { return {}; }
}

function saveProgress(sourceId, bookId, indexNo, title) {
  try {
    const all = loadProgress();
    const key = `${sourceId}|${bookId}`;
    all[key] = { sourceId, bookId, indexNo, title, at: Date.now() };
    // 只留最近 30 条，避免 localStorage 无界增长。
    const trimmed = Object.entries(all)
      .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
      .slice(0, 30);
    localStorage.setItem(PROGRESS_KEY, JSON.stringify(Object.fromEntries(trimmed)));
  } catch { /* 隐私模式下写入会失败，忽略即可 */ }
}

/** 站外链接统一加 noopener/noreferrer，并明确标记为新窗口打开。 */
function externalLink(href, text, className = 'text-link') {
  if (!/^https:\/\//i.test(href || '')) return null;
  return h('a', {
    className, text,
    attrs: { href, target: '_blank', rel: 'noopener noreferrer nofollow' }
  });
}

/** 每个页面顶部的固定说明，讲清这些内容的来源与性质。 */
function sourceNotice(extra) {
  return h('div', { className: 'card panel' },
    h('span', { className: 'eyebrow', text: '站外内容' }),
    h('p', { className: 'muted', text: extra || '以下作品来自站外公版书源，不属于本站作者的原创作品，也不会存入本站数据库。' })
  );
}

/** 来源徽标：作品卡片与阅读页都用它标注出处。 */
function sourceBadge(source) {
  if (!source) return null;
  return h('div', { className: 'novel-meta' },
    h('span', { className: 'tag', text: source.name }),
    source.license ? h('small', { className: 'muted', text: source.license }) : null
  );
}

/* ---------------------------------------------------------------- *
 * 书源首页：源列表 + 搜索
 * ---------------------------------------------------------------- */

export async function sourcesView(ctx) {
  const data = await api.get('/api/sources', { signal: ctx.signal });

  if (!data.enabled) {
    return shell(pageHead('书源', '站外公版作品'),
      emptyState('书源未开启', '站点管理员尚未启用外部书源功能。'));
  }

  const params = ctx.url.searchParams;
  const activeId = params.get('source') || data.sources[0]?.id || '';
  const query = params.get('q') || '';

  const searchForm = h('form', { className: 'toolbar' },
    field('source', '选择书源', {
      type: 'select', value: activeId,
      options: data.sources.map((s) => ({ value: s.id, label: s.name }))
    }),
    field('q', '搜索作品', { className: 'wide', type: 'search', value: query, placeholder: '输入书名或作者' }),
    h('button', { className: 'button', type: 'submit', text: '搜索' })
  );
  searchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const values = formValues(searchForm);
    ctx.navigate(`/sources${queryString({ source: values.source, q: values.q })}`);
  });

  const page = shell(
    pageHead('书源', '来自站外的公版作品'),
    sourceNotice(data.notice),
    searchForm
  );

  // 源清单：讲清每个源的授权与能力，自配置源额外标明正文不代理。
  const list = h('div', { className: 'card-grid' });
  for (const source of data.sources) {
    list.append(h('article', { className: 'card' },
      h('h3', { text: source.name }),
      h('div', { className: 'novel-meta' },
        h('span', { className: 'tag', text: source.custom ? '自配置' : '内置' }),
        h('small', { className: 'muted', text: source.license })
      ),
      h('p', { className: 'muted', text: source.attribution }),
      h('div', { className: 'page-actions' },
        externalLink(source.homepage, '访问原站 →'),
        source.licenseUrl ? externalLink(source.licenseUrl, '授权条款 →') : null
      )
    ));
  }
  page.append(h('section', { className: 'section' },
    h('div', { className: 'section-head' }, h('h2', { text: '可用书源' })), list));

  if (query && activeId) {
    page.append(await searchResults(ctx, activeId, query));
  } else {
    const recent = recentlyRead(ctx);
    if (recent) page.append(recent);
  }
  return page;
}

async function searchResults(ctx, sourceId, query) {
  const box = h('section', { className: 'section' },
    h('div', { className: 'section-head' }, h('h2', { text: `搜索「${query}」` })));
  try {
    const result = await api.get(`/api/sources/${encodeURIComponent(sourceId)}/search${queryString({ q: query })}`, { signal: ctx.signal });
    if (!result.items?.length) {
      box.append(emptyState('没有找到相关作品', '换个关键词，或者试试别的书源。'));
      return box;
    }
    const grid = h('div', { className: 'card-grid' });
    for (const item of result.items) {
      grid.append(h('article', { className: 'card' },
        h('h3', {}, h('a', {
          href: `/sources/book${queryString({ source: item.sourceId, id: item.bookId })}`,
          dataset: { link: '' }, text: item.title
        })),
        sourceBadge(result.source),
        item.author ? h('p', { className: 'muted', text: item.author }) : null,
        item.excerpt ? h('p', { className: 'novel-excerpt', text: item.excerpt }) : null,
        h('div', { className: 'page-actions' }, externalLink(item.originUrl, '原文 →'))
      ));
    }
    box.append(grid);
  } catch (error) {
    box.append(emptyState('搜索失败', error.message || '书源暂时无法访问，请稍后再试。'));
  }
  return box;
}

/** 本地记录的外部阅读进度。 */
function recentlyRead(ctx) {
  const entries = Object.values(loadProgress()).sort((a, b) => (b.at || 0) - (a.at || 0));
  if (!entries.length) return null;
  const panel = h('div', { className: 'card panel' });
  for (const entry of entries.slice(0, 10)) {
    panel.append(h('div', { className: 'list-row' },
      h('div', { className: 'list-row-main' },
        h('a', {
          href: `/sources/read${queryString({ source: entry.sourceId, id: entry.bookId, index: entry.indexNo })}`,
          dataset: { link: '' }, text: entry.title || entry.bookId
        }),
        h('small', { text: `第 ${entry.indexNo} 章` })
      ),
      h('a', {
        className: 'button small secondary',
        href: `/sources/book${queryString({ source: entry.sourceId, id: entry.bookId })}`,
        dataset: { link: '' }, text: '目录'
      })
    ));
  }
  return h('section', { className: 'section' },
    h('div', { className: 'section-head' },
      h('h2', { text: '继续阅读' }),
      h('small', { className: 'muted', text: '仅保存在本机浏览器' })),
    panel);
}

/* ---------------------------------------------------------------- *
 * 作品详情与目录
 * ---------------------------------------------------------------- */

export async function sourceBookView(ctx) {
  const sourceId = ctx.url.searchParams.get('source') || '';
  const bookId = ctx.url.searchParams.get('id') || '';
  if (!sourceId || !bookId) {
    return shell(emptyState('参数不完整', '请从书源列表进入。',
      h('a', { className: 'button', href: '/sources', dataset: { link: '' }, text: '返回书源' })));
  }

  const data = await api.get(
    `/api/sources/${encodeURIComponent(sourceId)}/book${queryString({ id: bookId })}`,
    { signal: ctx.signal }
  );
  const { book, source, chapters } = data;

  const meta = h('div', { className: 'detail-main' },
    h('h1', { text: book.title }),
    sourceBadge(source),
    book.author ? h('p', { className: 'muted', text: book.author }) : null,
    book.excerpt ? h('p', { className: 'synopsis', text: book.excerpt }) : null,
    h('div', { className: 'page-actions' },
      // 有目录时进第一章；Gutenberg 这类没有目录的也从第 1 页开始。
      h('a', {
        className: 'button',
        href: `/sources/read${queryString({ source: sourceId, id: bookId, index: 1 })}`,
        dataset: { link: '' },
        text: '开始阅读'
      }),
      externalLink(book.originUrl, '在原站查看 →', 'button secondary')
    ),
    h('p', { className: 'hint', text: source?.attribution || '' })
  );

  const page = shell(
    h('div', { className: 'page-actions' },
      h('a', { className: 'text-link', href: '/sources', dataset: { link: '' }, text: '← 返回书源' })),
    h('section', { className: 'detail-hero' }, meta)
  );

  if (chapters?.length) {
    const list = h('div', { className: 'chapter-list' });
    for (const item of chapters) {
      list.append(h('a', {
        className: 'chapter-link',
        href: `/sources/read${queryString({ source: sourceId, id: bookId, index: item.indexNo })}`,
        dataset: { link: '' }
      }, h('span', { text: `${item.indexNo}. ${item.title}` })));
    }
    page.append(h('section', { className: 'section' },
      h('div', { className: 'section-head' },
        h('h2', { text: `目录 · ${chapters.length}` }),
        externalLink(book.originUrl, '原文目录 →')),
      h('div', { className: 'card panel' }, list)));
  } else {
    // 整本书型的源（如 Gutenberg）没有章节接口，进入阅读页后才知道分了几页。
    page.append(h('section', { className: 'section' },
      h('div', { className: 'card panel' },
        h('p', { className: 'muted', text: '该书源以整本形式提供，本站按篇幅自动分页，进入阅读后可见分页目录。' }))));
  }
  return page;
}

/* ---------------------------------------------------------------- *
 * 外部作品阅读页
 *
 * 复用 reader.css 的全部样式与 localStorage 里的阅读偏好，
 * 因此字号、行距、版心、暗色在站内作品与外部作品之间是一致的。
 * 差别：没有评论与评分（内容不入库），进度只存本地，
 * 且页首页尾都必须带来源与授权声明。
 * ---------------------------------------------------------------- */

const PREF_KEY = 'novel.reader.preferences';

function preferences() {
  try {
    return { dark: false, fontSize: 20, lineHeight: 2, width: 780, ...(JSON.parse(localStorage.getItem(PREF_KEY)) || {}) };
  } catch {
    return { dark: false, fontSize: 20, lineHeight: 2, width: 780 };
  }
}

function savePreferences(value) {
  try { localStorage.setItem(PREF_KEY, JSON.stringify(value)); } catch { /* 隐私模式忽略 */ }
}

export async function sourceReaderView(ctx) {
  const sourceId = ctx.url.searchParams.get('source') || '';
  const bookId = ctx.url.searchParams.get('id') || '';
  const index = Number(ctx.url.searchParams.get('index') || 1) || 1;
  if (!sourceId || !bookId) {
    return shell(emptyState('参数不完整', '请从书源列表进入。',
      h('a', { className: 'button', href: '/sources', dataset: { link: '' }, text: '返回书源' })));
  }

  const path = `/api/sources/${encodeURIComponent(sourceId)}/chapter${queryString({ id: bookId, index })}`;
  let data;
  try {
    data = await api.get(path, { signal: ctx.signal });
  } catch (error) {
    // 422 表示该源不代理正文（自配置源），给出跳转而不是报错。
    if (error.status === 422 && error.code === 'SOURCE_UNSUPPORTED') {
      return linkOutPage(error.data || {}, sourceId, bookId);
    }
    throw error;
  }

  const { chapter, book, source, neighbors, chapterCount } = data;
  const prefs = preferences();

  document.body.classList.add('reader-mode');
  document.body.classList.toggle('reader-dark', prefs.dark);
  ctx.onCleanup(() => document.body.classList.remove('reader-mode', 'reader-dark'));

  const root = h('article', { className: `reader-page ${prefs.dark ? 'dark' : ''}` });
  root.style.setProperty('--reader-font-size', `${prefs.fontSize}px`);
  root.style.setProperty('--reader-line-height', String(prefs.lineHeight));
  root.style.setProperty('--reader-width', `${prefs.width}px`);

  const settings = h('section', { className: 'reader-settings', attrs: { 'aria-label': '阅读设置' } });
  const range = (label, key, min, max, step, unit) => {
    const output = h('output', { text: `${prefs[key]}${unit}` });
    const input = h('input', { attrs: { type: 'range', min, max, step, value: prefs[key], 'aria-label': label } });
    input.addEventListener('input', () => {
      prefs[key] = Number(input.value);
      output.textContent = `${prefs[key]}${unit}`;
      const prop = key === 'fontSize' ? 'font-size' : key === 'lineHeight' ? 'line-height' : 'width';
      const value = key === 'lineHeight' ? String(prefs[key]) : `${prefs[key]}px`;
      root.style.setProperty(`--reader-${prop}`, value);
      savePreferences(prefs);
    });
    settings.append(h('label', {}, h('span', { text: label }), input, output));
  };
  range('字号', 'fontSize', 16, 30, 1, 'px');
  range('行距', 'lineHeight', 1.5, 2.8, .1, '');
  range('版心', 'width', 600, 1100, 20, 'px');

  const darkButton = h('button', { type: 'button', text: prefs.dark ? '亮色' : '暗色', attrs: { 'aria-pressed': String(prefs.dark) } });
  darkButton.addEventListener('click', () => {
    prefs.dark = !prefs.dark;
    root.classList.toggle('dark', prefs.dark);
    document.body.classList.toggle('reader-dark', prefs.dark);
    darkButton.textContent = prefs.dark ? '亮色' : '暗色';
    darkButton.setAttribute('aria-pressed', String(prefs.dark));
    savePreferences(prefs);
  });

  const readHref = (n) => `/sources/read${queryString({ source: sourceId, id: bookId, index: n })}`;

  /*
   * 目录抽屉。
   * 章节接口只回传相邻序号，完整目录要另取详情接口——
   * 详情走的是同一个内存缓存，重复打开不会真的再请求一次源站。
   */
  const tocDrawer = h('aside', { className: 'reader-toc-drawer', attrs: { 'aria-label': '章节目录' } },
    h('div', { className: 'reader-toc-head' },
      h('h2', { text: `《${book.title}》目录` }),
      h('button', { className: 'icon-button', type: 'button', text: '×', attrs: { 'aria-label': '关闭目录' } })
    ),
    h('div', { className: 'reader-toc-list' }, h('p', { className: 'muted', text: '正在加载目录…' }))
  );
  tocDrawer.querySelector('button').addEventListener('click', () => tocDrawer.classList.remove('open'));

  const toggleToc = async () => {
    tocDrawer.classList.toggle('open');
    if (!tocDrawer.classList.contains('open') || tocDrawer.dataset.loaded) return;
    try {
      const detail = await api.get(
        `/api/sources/${encodeURIComponent(sourceId)}/book${queryString({ id: bookId })}`
      );
      const list = h('div', { className: 'reader-toc-list' });
      for (const item of detail.chapters || []) {
        list.append(h('a', {
          className: item.indexNo === index ? 'active' : '',
          href: readHref(item.indexNo), dataset: { link: '' },
          text: `${item.indexNo}. ${item.title}`
        }));
      }
      if (!list.childElementCount) list.append(h('p', { className: 'muted', text: '该书源没有分章目录。' }));
      tocDrawer.querySelector('.reader-toc-list').replaceWith(list);
      tocDrawer.dataset.loaded = '1';
    } catch (error) {
      tocDrawer.querySelector('.reader-toc-list').replaceChildren(h('p', { className: 'muted', text: error.message }));
    }
  };

  const topbar = h('div', { className: 'reader-topbar' },
    h('a', {
      href: `/sources/book${queryString({ source: sourceId, id: bookId })}`,
      dataset: { link: '' }, text: `← 《${book.title}》`
    }),
    h('div', { className: 'reader-toolbar' },
      h('button', { type: 'button', text: '目录', on: { click: toggleToc } }),
      h('button', { type: 'button', text: '设置', on: { click: () => settings.classList.toggle('open') } }),
      darkButton
    )
  );

  const paper = h('main', { className: 'reader-paper' },
    h('header', { className: 'reader-heading' },
      h('span', { className: 'eyebrow', text: `站外内容 · ${source?.name || ''}` }),
      h('h1', { text: chapter.title }),
      h('p', {
        text: `${formatNumber(chapter.wordCount)} 字${chapterCount ? ` · 共 ${chapterCount} 节` : ''}`
      })
    ),
    trustedHtml('div', chapter.html, { className: 'reader-content' }),
    // 授权声明放在正文之后：CC BY-SA 要求署名并让原文可达。
    h('aside', { className: 'author-note' },
      h('strong', { text: '内容来源' }),
      h('p', { text: source?.attribution || '' }),
      externalLink(chapter.originUrl || book.originUrl, '查看原文 →')
    )
  );

  const nav = h('nav', { className: 'reader-nav', attrs: { 'aria-label': '章节导航' } },
    neighbors?.prev
      ? h('a', { href: readHref(neighbors.prev), dataset: { link: '' }, text: '← 上一节' })
      : h('button', { disabled: true, text: '已是开头' }),
    h('button', { type: 'button', text: '章节目录', on: { click: toggleToc } }),
    neighbors?.next
      ? h('a', { href: readHref(neighbors.next), dataset: { link: '' }, text: '下一节 →' })
      : h('button', { disabled: true, text: '已是结尾' })
  );

  const float = h('div', { className: 'reader-float' },
    h('button', { type: 'button', text: '目', title: '章节目录', on: { click: toggleToc } }),
    h('button', { type: 'button', text: '顶', title: '回到顶部', on: { click: () => scrollTo({ top: 0, behavior: 'smooth' }) } })
  );
  const progressBar = h('div', { className: 'reader-progress', attrs: { 'aria-hidden': 'true' } }, h('span'));

  root.append(topbar, settings, paper, nav, tocDrawer, float, progressBar);

  // 外部作品没有 novel_id，进度只能落在本地；服务端不存在这条记录。
  saveProgress(sourceId, bookId, index, book.title);

  const onScroll = () => {
    const scrollable = Math.max(1, document.documentElement.scrollHeight - innerHeight);
    const percent = Math.max(0, Math.min(100, Math.round(scrollY / scrollable * 100)));
    progressBar.firstElementChild.style.width = `${percent}%`;
  };
  addEventListener('scroll', onScroll, { passive: true });
  ctx.onCleanup(() => removeEventListener('scroll', onScroll));
  requestAnimationFrame(onScroll);

  return root;
}

/** 自配置源不代理正文时的跳转页。 */
function linkOutPage(body, sourceId, bookId) {
  return shell(
    h('section', { className: 'card error-state' },
      h('span', { className: 'eyebrow', text: '站外阅读' }),
      h('h1', { text: '这一节需要到原站阅读' }),
      h('p', { className: 'muted', text: body.error || '该书源仅提供目录信息。' }),
      h('p', { className: 'hint', text: body.source?.attribution || '' }),
      h('div', { className: 'page-actions' },
        externalLink(body.readAt, '前往原站阅读 →', 'button'),
        h('a', {
          className: 'button secondary',
          href: `/sources/book${queryString({ source: sourceId, id: bookId })}`,
          dataset: { link: '' }, text: '返回目录'
        })
      )
    )
  );
}
