import { api } from '../api.js';
import { h, trustedHtml, formatNumber } from '../ui.js';
import { commentsSection } from './public.js';

const PREF_KEY = 'novel.reader.preferences';
const LOCAL_PROGRESS_KEY = 'novel.local.progress';

function readJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
}

function preferences() {
  return { dark: false, fontSize: 20, lineHeight: 2, width: 780, ...readJson(PREF_KEY, {}) };
}

function savePreferences(value) { localStorage.setItem(PREF_KEY, JSON.stringify(value)); }

export async function readerView(ctx, slug, index) {
  const data = await api.get(`/api/read/${encodeURIComponent(slug)}/${encodeURIComponent(index)}`, { signal: ctx.signal });
  const chapter = data.chapter;
  const novel = data.novel;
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
      root.style.setProperty(`--reader-${key === 'fontSize' ? 'font-size' : key === 'lineHeight' ? 'line-height' : 'width'}`, key === 'fontSize' || key === 'width' ? `${prefs[key]}px` : String(prefs[key]));
      savePreferences(prefs);
    });
    settings.append(h('label', {}, h('span', { text: label }), input, output));
  };
  range('字号', 'fontSize', 16, 30, 1, 'px');
  range('行距', 'lineHeight', 1.5, 2.8, .1, '');
  range('版心', 'width', 600, 1100, 20, 'px');

  const tocDrawer = h('aside', { className: 'reader-toc-drawer', attrs: { 'aria-label': '章节目录' } },
    h('div', { className: 'reader-toc-head' }, h('h2', { text: `《${novel.title}》目录` }), h('button', { className: 'icon-button', type: 'button', text: '×', attrs: { 'aria-label': '关闭目录' } })),
    h('div', { className: 'reader-toc-list' }, h('p', { className: 'muted', text: '正在加载目录…' }))
  );
  const toggleToc = async () => {
    tocDrawer.classList.toggle('open');
    if (!tocDrawer.classList.contains('open') || tocDrawer.dataset.loaded) return;
    try {
      const result = await api.get(`/api/novels/${encodeURIComponent(slug)}/chapters?pageSize=1000`);
      const list = h('div', { className: 'reader-toc-list' });
      for (const item of result.items || []) list.append(h('a', { className: item.indexNo === chapter.indexNo ? 'active' : '', href: `/read/${encodeURIComponent(slug)}/${item.indexNo}`, dataset: { link: '' }, text: `${item.indexNo}. ${item.title}` }));
      tocDrawer.querySelector('.reader-toc-list').replaceWith(list);
      tocDrawer.dataset.loaded = '1';
    } catch (error) { tocDrawer.querySelector('.reader-toc-list').replaceChildren(h('p', { className: 'muted', text: error.message })); }
  };
  tocDrawer.querySelector('button').addEventListener('click', () => tocDrawer.classList.remove('open'));

  const darkButton = h('button', { type: 'button', text: prefs.dark ? '亮色' : '暗色', attrs: { 'aria-pressed': String(prefs.dark) } });
  darkButton.addEventListener('click', () => {
    prefs.dark = !prefs.dark;
    root.classList.toggle('dark', prefs.dark);
    document.body.classList.toggle('reader-dark', prefs.dark);
    darkButton.textContent = prefs.dark ? '亮色' : '暗色';
    darkButton.setAttribute('aria-pressed', String(prefs.dark));
    savePreferences(prefs);
  });
  const topbar = h('div', { className: 'reader-topbar' },
    h('a', { href: `/novel/${encodeURIComponent(slug)}`, dataset: { link: '' }, text: `← 《${novel.title}》` }),
    h('div', { className: 'reader-toolbar' },
      h('button', { type: 'button', text: '目录', on: { click: toggleToc } }),
      h('button', { type: 'button', text: '设置', on: { click: () => settings.classList.toggle('open') } }),
      darkButton
    )
  );
  const paper = h('main', { className: 'reader-paper' },
    h('header', { className: 'reader-heading' },
      chapter.volumeTitle ? h('span', { className: 'eyebrow', text: chapter.volumeTitle }) : null,
      h('h1', { text: `第 ${chapter.indexNo} 章 ${chapter.title}` }),
      h('p', { text: `${formatNumber(chapter.wordCount)} 字 · ${formatNumber(chapter.viewCount)} 次阅读` })
    ),
    trustedHtml('div', chapter.contentHtml, { className: 'reader-content' }),
    chapter.authorNote ? h('aside', { className: 'author-note' }, h('strong', { text: '作者说' }), h('p', { text: chapter.authorNote })) : null
  );
  const nav = h('nav', { className: 'reader-nav', attrs: { 'aria-label': '章节导航' } },
    chapter.prev ? h('a', { href: `/read/${encodeURIComponent(slug)}/${chapter.prev.indexNo}`, dataset: { link: '' }, text: `← 上一章` }) : h('button', { disabled: true, text: '已是首章' }),
    h('button', { type: 'button', text: '章节目录', on: { click: toggleToc } }),
    chapter.next ? h('a', { href: `/read/${encodeURIComponent(slug)}/${chapter.next.indexNo}`, dataset: { link: '' }, text: `下一章 →` }) : h('button', { disabled: true, text: '已是末章' })
  );
  const float = h('div', { className: 'reader-float' },
    h('button', { type: 'button', text: '目', title: '章节目录', on: { click: toggleToc } }),
    h('button', { type: 'button', text: '顶', title: '回到顶部', on: { click: () => scrollTo({ top: 0, behavior: 'smooth' }) } })
  );
  const progressBar = h('div', { className: 'reader-progress', attrs: { 'aria-hidden': 'true' } }, h('span'));
  root.append(topbar, settings, paper, nav);
  if (data.settings?.allowComments) root.append(h('section', { className: 'reader-comments', id: 'comments' }, h('div', { className: 'section-head' }, h('h2', { text: '本章评论' })), commentsSection(ctx, novel.id, chapter.id)));
  root.append(tocDrawer, float, progressBar);

  let lastSaved = -1;
  let saveTimer = 0;
  const updateProgress = () => {
    const scrollable = Math.max(1, document.documentElement.scrollHeight - innerHeight);
    const percent = Math.max(0, Math.min(100, Math.round(scrollY / scrollable * 100)));
    progressBar.firstElementChild.style.width = `${percent}%`;
    if (Math.abs(percent - lastSaved) < 5 && percent < 100) return;
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(async () => {
      lastSaved = percent;
      if (ctx.user) {
        try { await api.post('/api/progress', { novelId: novel.id, chapterId: chapter.id, percent }); } catch { /* 阅读不因进度同步中断 */ }
      } else {
        const all = readJson(LOCAL_PROGRESS_KEY, {});
        all[novel.id] = { novelId: novel.id, slug, title: novel.title, chapterId: chapter.id, chapterIndex: chapter.indexNo, chapterTitle: chapter.title, percent, updatedAt: new Date().toISOString() };
        localStorage.setItem(LOCAL_PROGRESS_KEY, JSON.stringify(all));
      }
    }, 900);
  };
  addEventListener('scroll', updateProgress, { passive: true });
  ctx.onCleanup(() => { removeEventListener('scroll', updateProgress); clearTimeout(saveTimer); });
  requestAnimationFrame(updateProgress);
  return root;
}
