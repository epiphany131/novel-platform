import { api } from './api.js';
import { h, errorState } from './ui.js';
import { homeView, libraryView, searchView, rankView, novelView, authorView, aboutView, offlineView } from './views/public.js';
import { readerView } from './views/reader.js';
import { loginView, registerView, shelfView, notificationsView, meView } from './views/account.js';
import { sourcesView, sourceBookView, sourceReaderView } from './views/sources.js';
import {
  studioOverviewView, studioNovelsView, studioNovelNewView, studioNovelView,
  studioChapterNewView, studioChapterView, studioStatsView
} from './views/studio.js';
import {
  adminOverviewView, adminReviewView, adminChapterReviewView, adminUsersView,
  adminReportsView, adminCommentsView, adminCategoriesView, adminSensitiveWordsView,
  adminSettingsView, adminAuditView
} from './views/admin.js';
import { registerServiceWorker, watchConnection, watchInstallPrompt, iosInstallHint, isStandalone } from './pwa.js';

/**
 * 路由表：按顺序匹配，第一条命中即渲染。
 * 段落中的 :name 会作为位置参数按顺序传给视图函数。
 * guard 指定进入所需的最低身份，未满足时跳登录或提示无权限。
 */
const ROUTES = [
  { path: '/', view: homeView },
  { path: '/library', view: libraryView },
  { path: '/search', view: searchView },
  { path: '/rank', view: rankView },
  { path: '/about', view: aboutView },
  { path: '/offline', view: offlineView },
  // 外部书源：独立分区，不参与首页精选、榜单与站内搜索。
  { path: '/sources', view: sourcesView },
  { path: '/sources/book', view: sourceBookView },
  { path: '/sources/read', view: sourceReaderView, chrome: false },
  { path: '/login', view: loginView, guest: true },
  { path: '/register', view: registerView, guest: true },
  { path: '/novel/:slug', view: novelView },
  { path: '/read/:slug/:index', view: readerView, chrome: false },
  { path: '/author/:username', view: authorView },
  { path: '/shelf', view: shelfView, guard: 'user' },
  { path: '/notifications', view: notificationsView, guard: 'user' },
  { path: '/me', view: meView, guard: 'user' },
  { path: '/studio', view: studioOverviewView, guard: 'author' },
  { path: '/studio/novels', view: studioNovelsView, guard: 'author' },
  { path: '/studio/novels/new', view: studioNovelNewView, guard: 'author' },
  { path: '/studio/novels/:id/chapters/new', view: studioChapterNewView, guard: 'author' },
  { path: '/studio/novels/:id/stats', view: studioStatsView, guard: 'author' },
  { path: '/studio/novels/:id', view: studioNovelView, guard: 'author' },
  { path: '/studio/chapters/:id', view: studioChapterView, guard: 'author' },
  { path: '/admin', view: adminOverviewView, guard: 'moderator' },
  { path: '/admin/review', view: adminReviewView, guard: 'moderator' },
  { path: '/admin/review/chapters/:id', view: adminChapterReviewView, guard: 'moderator' },
  { path: '/admin/comments', view: adminCommentsView, guard: 'moderator' },
  { path: '/admin/reports', view: adminReportsView, guard: 'moderator' },
  { path: '/admin/users', view: adminUsersView, guard: 'admin' },
  { path: '/admin/categories', view: adminCategoriesView, guard: 'admin' },
  { path: '/admin/sensitive-words', view: adminSensitiveWordsView, guard: 'admin' },
  { path: '/admin/settings', view: adminSettingsView, guard: 'admin' },
  { path: '/admin/audit', view: adminAuditView, guard: 'admin' }
];

const ROLE_RANK = { reader: 0, author: 1, moderator: 2, admin: 3 };
const GUARD_RANK = { user: 0, author: 1, moderator: 2, admin: 3 };

const state = { site: null, user: null };
let activeController = null;
let cleanups = [];
let renderToken = 0;

const dom = {
  app: document.getElementById('app'),
  header: document.getElementById('site-header'),
  footer: document.getElementById('site-footer'),
  nav: document.getElementById('site-nav'),
  navToggle: document.getElementById('nav-toggle'),
  account: document.getElementById('account-nav'),
  search: document.getElementById('header-search'),
  searchInput: document.getElementById('global-search'),
  progress: document.getElementById('route-progress'),
  toasts: document.getElementById('toast-region'),
  dialog: document.getElementById('app-dialog'),
  dialogTitle: document.getElementById('dialog-title'),
  dialogBody: document.getElementById('dialog-body'),
  dialogActions: document.getElementById('dialog-actions'),
  tabBar: document.getElementById('tab-bar'),
  offlineBanner: document.getElementById('offline-banner')
};

/* ---------- 提示与对话框 ---------- */

function toast(message, kind = 'success', timeout = 3600) {
  const node = h('div', { className: `toast ${kind}`, attrs: { role: kind === 'error' ? 'alert' : 'status' } },
    h('span', { text: String(message || '') }),
    h('button', { className: 'icon-button', type: 'button', text: '×', attrs: { 'aria-label': '关闭提示' } })
  );
  const dismiss = () => { node.classList.add('leaving'); setTimeout(() => node.remove(), 220); };
  node.querySelector('button').addEventListener('click', dismiss);
  dom.toasts.append(node);
  setTimeout(dismiss, timeout);
}

function closeModal(result = 'cancel') {
  if (dom.dialog.open) dom.dialog.close(result);
}

/**
 * 打开对话框。actions=false 时由调用方自己在内容里提供按钮。
 * @returns {Promise<boolean>} 是否点击了确认
 */
function modal(title, content, { actions = true, confirmText = '确认', danger = true } = {}) {
  dom.dialogTitle.textContent = title;
  dom.dialogBody.replaceChildren(content instanceof Node ? content : h('p', { text: String(content || '') }));
  dom.dialogActions.replaceChildren();
  if (actions) {
    dom.dialogActions.append(
      h('button', { className: 'button secondary', value: 'cancel', text: '取消' }),
      h('button', { className: `button ${danger ? 'danger' : ''}`, value: 'confirm', text: confirmText })
    );
  }
  dom.dialogActions.hidden = !actions;
  dom.dialog.showModal();
  return new Promise((resolve) => {
    dom.dialog.addEventListener('close', () => resolve(dom.dialog.returnValue === 'confirm'), { once: true });
  });
}

function confirmDialog(title, message, confirmText = '确认') {
  return modal(title, h('p', { className: 'preserve', text: message }), { confirmText });
}

/* ---------- 会话与站点状态 ---------- */

function updateUnread(count) {
  if (state.user) state.user.unreadCount = Number(count || 0);
  renderAccountNav();
}

function setUser(user) {
  state.user = user || null;
  if (!user) api.clearCsrf();
  renderAccountNav();
}

function renderAccountNav() {
  const nav = dom.account;
  nav.replaceChildren();
  const { user } = state;
  if (!user) {
    nav.append(
      h('a', { className: 'text-link', href: '/login', dataset: { link: '' }, text: '登录' }),
      h('a', { className: 'button small', href: '/register', dataset: { link: '' }, text: '注册' })
    );
    return;
  }
  const unread = Number(user.unreadCount || 0);
  const bell = h('a', { className: 'icon-link', href: '/notifications', dataset: { link: '' }, attrs: { 'aria-label': unread ? `消息通知，${unread} 条未读` : '消息通知' } },
    h('span', { attrs: { 'aria-hidden': 'true' }, text: '✉' }),
    unread ? h('em', { className: 'badge', text: unread > 99 ? '99+' : String(unread) }) : null
  );
  const menu = h('details', { className: 'account-menu' },
    h('summary', {}, h('span', { className: 'avatar small', text: (user.displayName || user.username || '读').slice(0, 1) }), h('span', { className: 'account-name', text: user.displayName || user.username })),
    h('div', { className: 'account-dropdown' },
      h('a', { href: '/me', dataset: { link: '' }, text: '个人设置' }),
      h('a', { href: '/shelf', dataset: { link: '' }, text: '我的书架' }),
      ROLE_RANK[user.role] >= ROLE_RANK.author ? h('a', { href: '/studio', dataset: { link: '' }, text: '创作中心' }) : null,
      ROLE_RANK[user.role] >= ROLE_RANK.moderator ? h('a', { href: '/admin', dataset: { link: '' }, text: '管理后台' }) : null,
      h('button', { type: 'button', text: '退出登录', on: { click: logout } })
    )
  );
  nav.append(bell, menu);
}

async function logout() {
  try {
    await api.post('/api/auth/logout', {});
  } catch (error) {
    toast(error.message, 'error');
  }
  setUser(null);
  toast('已退出登录');
  navigate('/', { replace: true });
}

function applySite(site) {
  if (!site) return;
  state.site = site;
  document.title = site.siteName || '墨阅书斋';
  const set = (id, value) => { const node = document.getElementById(id); if (node) node.textContent = value || ''; };
  set('brand-name', site.siteName);
  set('brand-tagline', site.tagline);
  set('footer-name', site.siteName);
  set('footer-description', site.description);
  set('footer-text', site.footerText);
  set('footer-icp', site.icpNumber);
  // 书源入口只在后台开启后出现，避免点进去看到「未开启」。
  const sourcesLink = document.getElementById('nav-sources');
  if (sourcesLink) sourcesLink.hidden = !site.enableExternalSources;
  document.querySelector('meta[name="description"]')?.setAttribute('content', site.description || '');
}

async function loadSite() {
  try {
    const data = await api.get('/api/site');
    applySite(data.site);
    setUser(data.user);
  } catch {
    // 站点信息拉取失败不阻塞渲染，保留页面静态默认值。
    renderAccountNav();
  }
}

/* ---------- 路由 ---------- */

function matchRoute(pathname) {
  const segments = pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  for (const route of ROUTES) {
    const pattern = route.path.replace(/\/+$/, '').split('/').filter(Boolean);
    if (pattern.length !== segments.length) continue;
    const params = [];
    let matched = true;
    for (let i = 0; i < pattern.length; i += 1) {
      if (pattern[i].startsWith(':')) {
        params.push(decodeURIComponent(segments[i]));
      } else if (pattern[i] !== segments[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return { route, params };
  }
  return null;
}

function guardAllows(route) {
  if (!route.guard) return true;
  if (!state.user) return false;
  return ROLE_RANK[state.user.role] >= GUARD_RANK[route.guard];
}

function notFoundView() {
  return h('div', { className: 'page-shell' }, h('section', { className: 'card error-state' },
    h('span', { className: 'eyebrow', text: '错误 404' }),
    h('h1', { text: '这一页尚未写就' }),
    h('p', { className: 'muted', text: '你访问的页面不存在，或已被移动。' }),
    h('div', { className: 'page-actions' },
      h('a', { className: 'button', href: '/', dataset: { link: '' }, text: '返回首页' }),
      h('a', { className: 'button secondary', href: '/library', dataset: { link: '' }, text: '浏览书库' })
    )
  ));
}

function forbiddenView(route) {
  return h('div', { className: 'page-shell' }, h('section', { className: 'card error-state' },
    h('span', { className: 'eyebrow', text: '权限不足' }),
    h('h1', { text: route.guard === 'author' ? '需要作者权限' : '需要管理权限' }),
    h('p', { className: 'muted', text: '当前账号无法访问该页面。如需开通权限，请联系站点管理员。' }),
    h('div', { className: 'page-actions' }, h('a', { className: 'button', href: '/', dataset: { link: '' }, text: '返回首页' }))
  ));
}

function markActiveNav(pathname) {
  for (const link of dom.nav.querySelectorAll('a')) {
    const href = link.getAttribute('href');
    const active = href === '/' ? pathname === '/' : pathname.startsWith(href);
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  for (const link of dom.tabBar?.querySelectorAll('a') || []) {
    const href = link.dataset.tab;
    const active = href === '/' ? pathname === '/' : pathname.startsWith(href);
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function runCleanups() {
  for (const fn of cleanups) {
    try { fn(); } catch { /* 清理失败不影响后续渲染 */ }
  }
  cleanups = [];
}

async function render() {
  const token = ++renderToken;
  const url = new URL(location.href);
  const matched = matchRoute(url.pathname);

  activeController?.abort();
  activeController = new AbortController();
  runCleanups();
  closeModal();
  dom.progress.classList.add('active');

  const chrome = matched?.route.chrome !== false;
  dom.header.hidden = !chrome;
  dom.footer.hidden = !chrome;
  // 阅读页把整屏留给正文，底部标签栏与它的占位内边距一起撤掉。
  if (dom.tabBar) {
    dom.tabBar.hidden = !chrome;
    document.body.classList.toggle('has-tab-bar', chrome);
  }
  markActiveNav(url.pathname);
  if (dom.searchInput && url.pathname === '/search') dom.searchInput.value = url.searchParams.get('q') || '';

  const ctx = {
    url,
    site: state.site,
    user: state.user,
    signal: activeController.signal,
    navigate,
    refresh: () => render(),
    toast,
    modal,
    closeModal,
    confirm: confirmDialog,
    setUser,
    updateUnread,
    onCleanup: (fn) => { if (typeof fn === 'function') cleanups.push(fn); }
  };

  try {
    let node;
    if (!matched) {
      node = notFoundView();
    } else if (matched.route.guest && state.user) {
      // 已登录用户访问登录/注册页时直接回首页。
      navigate('/', { replace: true });
      return;
    } else if (!guardAllows(matched.route)) {
      node = state.user
        ? forbiddenView(matched.route)
        : (navigate(`/login?next=${encodeURIComponent(url.pathname + url.search)}`, { replace: true }), null);
      if (!node) return;
    } else {
      node = await matched.route.view(ctx, ...matched.params);
    }
    if (token !== renderToken) return;
    dom.app.replaceChildren(node);
  } catch (error) {
    if (error?.name === 'AbortError' || token !== renderToken) return;
    if (error?.status === 401) {
      setUser(null);
      navigate(`/login?next=${encodeURIComponent(url.pathname + url.search)}`, { replace: true });
      return;
    }
    dom.app.replaceChildren(errorState(error, () => render()));
  } finally {
    if (token === renderToken) dom.progress.classList.remove('active');
  }

  if (!location.hash) scrollTo({ top: 0 });
  else document.getElementById(location.hash.slice(1))?.scrollIntoView({ behavior: 'smooth' });
  dom.nav.classList.remove('open');
  dom.navToggle?.setAttribute('aria-expanded', 'false');
}

/* 顶栏滚动阴影 */
let scrollTicking = false;
function updateHeaderShadow() {
  if (!scrollTicking) {
    requestAnimationFrame(() => {
      dom.header.classList.toggle('scrolled', window.scrollY > 8);
      scrollTicking = false;
    });
    scrollTicking = true;
  }
}
window.addEventListener('scroll', updateHeaderShadow, { passive: true });

function navigate(target, { replace = false } = {}) {
  const next = new URL(target, location.origin);
  if (next.origin !== location.origin) {
    location.href = target;
    return;
  }
  const current = location.pathname + location.search + location.hash;
  const destination = next.pathname + next.search + next.hash;
  if (destination === current) {
    render();
    return;
  }
  if (replace) history.replaceState({}, '', destination);
  else history.pushState({}, '', destination);
  render();
}

/* ---------- 全局事件 ---------- */

document.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest('a[data-link]');
  if (!link) {
    // 点击别处时关闭账户下拉菜单。
    for (const menu of document.querySelectorAll('details.account-menu[open]')) {
      if (!menu.contains(event.target)) menu.open = false;
    }
    return;
  }
  const href = link.getAttribute('href');
  if (!href || href.startsWith('http') || href.startsWith('//') || link.target === '_blank') return;
  event.preventDefault();
  const menu = link.closest('details.account-menu');
  if (menu) menu.open = false;
  // 纯锚点不进路由：'#' 是占位符，'#id' 只需在当前页滚动。
  if (href === '#') return;
  if (href.startsWith('#')) {
    document.getElementById(href.slice(1))?.scrollIntoView({ behavior: 'smooth' });
    return;
  }
  navigate(href);
});

addEventListener('popstate', () => render());

addEventListener('auth:expired', () => {
  if (!state.user) return;
  setUser(null);
  toast('登录状态已过期，请重新登录', 'error');
});

dom.navToggle?.addEventListener('click', () => {
  const open = dom.nav.classList.toggle('open');
  dom.navToggle.setAttribute('aria-expanded', String(open));
});

dom.search?.addEventListener('submit', (event) => {
  event.preventDefault();
  const query = (dom.searchInput?.value || '').trim();
  if (!query) return;
  navigate(`/search?q=${encodeURIComponent(query)}`);
});

dom.dialog?.addEventListener('cancel', (event) => {
  event.preventDefault();
  closeModal('cancel');
});

/* ---------- PWA ---------- */

/** 新版本就绪：给一个不打断阅读的提示，由用户决定何时切换。 */
function setupUpdatePrompt() {
  registerServiceWorker((activate) => {
    const node = h('div', { className: 'toast' },
      h('span', { text: '有新版本可用' }),
      h('button', { className: 'text-link', type: 'button', text: '立即刷新', on: { click: activate } }),
      h('button', { className: 'icon-button', type: 'button', text: '×', attrs: { 'aria-label': '稍后再说' } })
    );
    node.querySelector('.icon-button').addEventListener('click', () => node.remove());
    dom.toasts.append(node);
  });
}

function setupOfflineBanner() {
  watchConnection((offline) => {
    if (dom.offlineBanner) dom.offlineBanner.hidden = !offline;
  });
}

/** 安装引导：Android 用 beforeinstallprompt，iOS 只能给文字步骤。 */
function setupInstallPrompt() {
  watchInstallPrompt((prompt) => {
    const node = h('div', { className: 'toast' },
      h('span', { text: '把墨阅书斋安装到主屏幕？' }),
      h('button', { className: 'text-link', type: 'button', text: '安装', on: { click: async () => { node.remove(); await prompt(); } } }),
      h('button', { className: 'icon-button', type: 'button', text: '×', attrs: { 'aria-label': '不再提示' } })
    );
    node.querySelector('.icon-button').addEventListener('click', () => node.remove());
    dom.toasts.append(node);
  });

  const ios = iosInstallHint();
  if (!ios) return;
  // iOS 首次进站就弹提示很扰人，等用户真正读了点东西再说。
  const show = () => {
    const node = h('div', { className: 'toast' },
      h('span', { text: '点击底部分享按钮，选择「添加到主屏幕」即可安装' }),
      h('button', { className: 'icon-button', type: 'button', text: '×', attrs: { 'aria-label': '不再提示' } })
    );
    node.querySelector('.icon-button').addEventListener('click', () => { ios.dismiss(); node.remove(); });
    dom.toasts.append(node);
    setTimeout(() => node.remove(), 12000);
  };
  setTimeout(show, 25000);
}

async function boot() {
  // standalone 下始终显示底部标签栏，即使窗口被拉得很宽。
  if (isStandalone()) document.body.classList.add('standalone');
  setupUpdatePrompt();
  setupOfflineBanner();
  setupInstallPrompt();
  await loadSite();
  await render();
}

boot();
