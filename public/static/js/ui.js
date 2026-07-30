export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'className') node.className = value;
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style') Object.assign(node.style, value);
    else if (key === 'attrs') {
      for (const [name, attrValue] of Object.entries(value)) {
        if (attrValue !== undefined && attrValue !== null && attrValue !== false) node.setAttribute(name, attrValue === true ? '' : String(attrValue));
      }
    } else if (key === 'on') {
      for (const [event, listener] of Object.entries(value)) node.addEventListener(event, listener);
    } else if (key in node && key !== 'form') node[key] = value;
    else node.setAttribute(key, String(value));
  }
  node.append(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false).map((child) => child instanceof Node ? child : document.createTextNode(String(child))));
  return node;
}

/** 仅供服务端已净化的 contentHtml / snippetHtml 使用。绝不传入用户原始文本。 */
export function trustedHtml(tag, controlledHtml, props = {}) {
  const node = h(tag, props);
  const template = document.createElement('template');
  template.innerHTML = typeof controlledHtml === 'string' ? controlledHtml : '';
  for (const unsafe of template.content.querySelectorAll('script,style,iframe,object,embed,form,base,meta,link')) unsafe.remove();
  for (const element of template.content.querySelectorAll('*')) {
    for (const attr of [...element.attributes]) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim().toLowerCase();
      if (name.startsWith('on') || name === 'style' || ((name === 'href' || name === 'src') && value.startsWith('javascript:'))) element.removeAttribute(attr.name);
    }
  }
  node.append(template.content.cloneNode(true));
  return node;
}

export function safeInternalHref(value, fallback = '#') {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return fallback;
  return value;
}

export function formatNumber(value) {
  const number = Number(value || 0);
  if (number >= 100000000) return `${(number / 100000000).toFixed(number >= 1000000000 ? 0 : 1)}亿`;
  if (number >= 10000) return `${(number / 10000).toFixed(number >= 100000 ? 0 : 1)}万`;
  return new Intl.NumberFormat('zh-CN').format(number);
}

export function formatDate(value, withTime = false) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', withTime ? {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  } : { year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

export function relativeTime(value) {
  if (!value) return '暂无';
  const timestamp = new Date(value).getTime();
  if (Number.isNaN(timestamp)) return '暂无';
  const seconds = Math.round((timestamp - Date.now()) / 1000);
  const ranges = [['年', 31536000], ['个月', 2592000], ['天', 86400], ['小时', 3600], ['分钟', 60]];
  const rtf = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });
  for (const [unitText, amount] of ranges) {
    if (Math.abs(seconds) >= amount) {
      const unit = unitText === '年' ? 'year' : unitText === '个月' ? 'month' : unitText === '天' ? 'day' : unitText === '小时' ? 'hour' : 'minute';
      return rtf.format(Math.round(seconds / amount), unit);
    }
  }
  return '刚刚';
}

export const labels = {
  serializing: '连载中', completed: '已完结', paused: '暂停更新',
  draft: '草稿', pending: '待审核', approved: '已发布', rejected: '未通过', removed: '已下架',
  published: '已发布', hidden: '已隐藏', active: '正常', muted: '禁言', banned: '封禁',
  open: '待处理', resolved: '已处理', reader: '读者', author: '作者', moderator: '版主', admin: '管理员',
  hot: '热度榜', favorite: '收藏榜', rating: '口碑榜', latest: '新书榜', updated: '更新榜', words: '字数榜'
};

export function statusBadge(status) {
  return h('span', { className: `status ${status || 'draft'}`, text: labels[status] || status || '未知' });
}

export function cover(novel, className = 'novel-cover') {
  const box = h('div', { className });
  if (novel?.coverUrl) {
    box.append(h('img', { src: safeInternalHref(novel.coverUrl, ''), alt: `${novel.title || '作品'}封面`, loading: 'lazy' }));
  } else {
    box.append(h('div', { className: 'cover-placeholder', text: novel?.title || '墨阅书斋' }));
  }
  return box;
}

export function novelCard(novel) {
  const author = novel?.author || {};
  const card = h('article', { className: 'card novel-card' });
  const coverLink = h('a', { href: safeInternalHref(novel?.url || `/novel/${encodeURIComponent(novel?.slug || '')}`), dataset: { link: '' }, attrs: { 'aria-label': `阅读《${novel?.title || ''}》详情` } }, cover(novel));
  const info = h('div', { className: 'novel-info' },
    h('h3', {}, h('a', { href: safeInternalHref(novel?.url || `/novel/${encodeURIComponent(novel?.slug || '')}`), dataset: { link: '' }, text: novel?.title || '未命名作品' })),
    h('div', { className: 'novel-meta' },
      // 佚名作品没有主页可跳，渲染成纯文本而不是死链。
      author.username
        ? h('a', { href: `/author/${encodeURIComponent(author.username)}`, dataset: { link: '' }, text: author.displayName || author.username })
        : h('span', { text: '佚名' }),
      h('span', { text: '·' }),
      h('span', { text: novel?.category?.name || labels[novel?.serialStatus] || '小说' })
    ),
    h('p', { className: 'novel-excerpt', text: novel?.excerpt || novel?.synopsis || '暂无简介' }),
    h('div', { className: 'metric-row' },
      h('span', {}, h('strong', { text: formatNumber(novel?.wordCount) }), ' 字'),
      h('span', {}, '★ ', h('strong', { text: Number(novel?.ratingAvg || 0).toFixed(1) }))
    )
  );
  card.append(coverLink, info);
  return card;
}

export function cardGrid(items) {
  const grid = h('div', { className: 'card-grid' });
  for (const item of items || []) grid.append(novelCard(item));
  return grid;
}

export function emptyState(title, detail = '', action = null) {
  const box = h('div', { className: 'empty-state' },
    h('span', { className: 'empty-mark', text: '卷' }),
    h('strong', { text: title }),
    detail ? h('p', { text: detail }) : null
  );
  if (action) box.append(action);
  return box;
}

export function errorState(error, retry) {
  const status = error?.status;
  const title = status === 404 ? '这一页尚未写就' : status === 403 ? '暂无访问权限' : status === 401 ? '请先登录' : '页面加载失败';
  return h('div', { className: 'page-shell' }, h('section', { className: 'card error-state' },
    h('span', { className: 'eyebrow', text: status ? `错误 ${status}` : '连接异常' }),
    h('h1', { text: title }),
    h('p', { className: 'muted', text: error?.message || '请稍后再试。' }),
    h('div', { className: 'page-actions' },
      status === 401 ? h('a', { className: 'button', href: `/login?next=${encodeURIComponent(location.pathname + location.search)}`, dataset: { link: '' }, text: '前往登录' }) : null,
      retry ? h('button', { className: 'button secondary', type: 'button', text: '重新加载', on: { click: retry } }) : null,
      h('a', { className: 'button secondary', href: '/', dataset: { link: '' }, text: '返回首页' })
    )
  ));
}

export function pagination(data, onPage) {
  const totalPages = Number(data?.totalPages || 1);
  const current = Number(data?.page || 1);
  if (totalPages <= 1) return null;
  const node = h('nav', { className: 'pagination', attrs: { 'aria-label': '分页' } });
  const add = (text, page, active = false, disabled = false) => node.append(h('button', {
    type: 'button', text, disabled, className: active ? 'active' : '', attrs: active ? { 'aria-current': 'page' } : {},
    on: { click: () => onPage(page) }
  }));
  add('‹', Math.max(1, current - 1), false, current <= 1);
  const pages = new Set([1, totalPages, current - 2, current - 1, current, current + 1, current + 2]);
  let previous = 0;
  for (const page of [...pages].filter((value) => value >= 1 && value <= totalPages).sort((a, b) => a - b)) {
    if (page - previous > 1) node.append(h('span', { text: '…' }));
    add(String(page), page, page === current);
    previous = page;
  }
  add('›', Math.min(totalPages, current + 1), false, current >= totalPages);
  return node;
}

export function field(name, label, options = {}) {
  const id = options.id || `field-${name}`;
  const attrs = { id, name, ...(options.attrs || {}) };
  let control;
  if (options.type === 'textarea') control = h('textarea', { attrs, placeholder: options.placeholder || '', value: options.value || '' });
  else if (options.type === 'select') {
    control = h('select', { attrs });
    for (const option of options.options || []) control.append(h('option', { value: option.value, text: option.label, selected: String(option.value) === String(options.value ?? '') }));
  } else control = h('input', { attrs: { ...attrs, type: options.type || 'text', value: options.value ?? '', placeholder: options.placeholder || '' } });
  return h('div', { className: `field ${options.className || ''}` },
    h('label', { attrs: { for: id }, text: label }), control,
    options.hint ? h('p', { className: 'hint', text: options.hint }) : null,
    h('p', { className: 'field-error', attrs: { 'data-error-for': name } })
  );
}

export function formValues(form) {
  return Object.fromEntries(new FormData(form).entries());
}

export function setFormBusy(form, busy, text = '处理中…') {
  for (const control of form.elements) control.disabled = busy;
  const submit = form.querySelector('[type="submit"]');
  if (submit) {
    if (busy) {
      submit.dataset.originalText = submit.textContent;
      submit.textContent = text;
    } else if (submit.dataset.originalText) {
      submit.textContent = submit.dataset.originalText;
      delete submit.dataset.originalText;
    }
  }
}

export function queryString(values) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value !== '' && value !== null && value !== undefined) params.set(key, value);
  const string = params.toString();
  return string ? `?${string}` : '';
}

export function pageHead(title, description = '', actions = []) {
  return h('header', { className: 'page-head' },
    h('div', {}, h('span', { className: 'eyebrow', text: '墨阅书斋' }), h('h1', { text: title }), description ? h('p', { text: description }) : null),
    actions.length ? h('div', { className: 'page-actions' }, ...actions) : null
  );
}

/** id 用于锚点跳转，例如通知里的 /novel/xxx#comments。 */
export function section(title, content, action = null, id = '') {
  return h('section', { className: 'section', id: id || undefined }, h('div', { className: 'section-head' }, h('h2', { text: title }), action), content);
}

export function consoleNav(type, active, role = '') {
  const studio = [
    ['/studio', '创作概览'], ['/studio/novels', '作品管理'], ['/studio/novels/new', '创建作品']
  ];
  const admin = [
    ['/admin', '管理概览'], ['/admin/review', '内容审核'], ['/admin/users', '用户管理'], ['/admin/reports', '举报处理'],
    ['/admin/comments', '评论管理'], ['/admin/categories', '分类管理'], ['/admin/sensitive-words', '敏感词'], ['/admin/settings', '站点设置'], ['/admin/audit', '审计日志']
  ];
  const account = [['/me', '个人设置'], ['/shelf', '我的书架'], ['/notifications', '消息通知']];
  const links = type === 'studio' ? studio : type === 'admin' ? admin : account;
  const nav = h('nav', { className: 'card side-nav', attrs: { 'aria-label': type === 'admin' ? '管理后台导航' : type === 'studio' ? '创作中心导航' : '账户导航' } }, h('h2', { text: type === 'admin' ? '管理后台' : type === 'studio' ? '创作中心' : '个人中心' }));
  for (const [href, text] of links) nav.append(h('a', { href, dataset: { link: '' }, className: active === href ? 'active' : '', text }));
  if (type === 'studio' && (role === 'moderator' || role === 'admin')) nav.append(h('a', { href: '/admin', dataset: { link: '' }, text: '进入管理后台' }));
  return nav;
}

export function dataTable(headers, rows) {
  const table = h('table', { className: 'data-table' }, h('thead', {}, h('tr', {}, ...headers.map((text) => h('th', { text })))));
  const tbody = h('tbody');
  for (const row of rows) tbody.append(h('tr', {}, ...row.map((cell) => h('td', {}, cell instanceof Node ? cell : String(cell ?? '—')))));
  table.append(tbody);
  return h('div', { className: 'data-table-wrap' }, table);
}

export function chart(trend, valueKey = 'views') {
  const points = Array.isArray(trend) ? trend : [];
  const values = points.map((item) => Number(item?.[valueKey] ?? item?.value ?? 0));
  const max = Math.max(1, ...values);
  const node = h('div', { className: 'trend-chart', attrs: { 'aria-label': '趋势图' } });
  points.forEach((item, index) => {
    // 后端返回 { day, views }；兼容旧字段名 date/value。
    const day = String(item?.day || item?.date || '');
    const bar = h('div', {
      className: 'trend-bar',
      style: { height: `${Math.max(3, (values[index] / max) * 100)}%` },
      attrs: { title: `${day}：${values[index]}` }
    });
    if (points.length <= 15 || index % 5 === 0) bar.append(h('span', { text: day.slice(5) }));
    node.append(bar);
  });
  return node;
}
