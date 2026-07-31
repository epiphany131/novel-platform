import { api } from '../api.js';
import {
  h, formatNumber, formatDate, relativeTime, labels, emptyState, pagination,
  field, formValues, setFormBusy, queryString, pageHead, consoleNav, statusBadge,
  dataTable, chart, safeInternalHref
} from '../ui.js';

const REPORT_REASONS = {
  spam: '广告与垃圾信息', abuse: '人身攻击 / 辱骂', porn: '色情低俗', violence: '暴力血腥',
  plagiarism: '抄袭侵权', illegal: '违法违规', other: '其他'
};

const TARGET_TYPES = { novel: '作品', chapter: '章节', comment: '评论', user: '用户' };

/**
 * 审计动作的中文标签。后端会写入内容审核、用户治理、站点运营以及
 * 作者与账号自助操作等动作，未收录的动作会原样显示英文标识。
 */
const AUDIT_ACTIONS = {
  'novel.review.approved': '作品通过', 'novel.review.rejected': '作品驳回', 'novel.review.removed': '作品下架',
  'novel.featured': '精选设置', 'chapter.review.approved': '章节通过', 'chapter.review.rejected': '章节驳回',
  'chapter.review.removed': '章节下架', 'user.role': '调整角色', 'settings.update': '修改设置',
  'system.maintenance': '数据库维护', 'category.create': '新建分类', 'category.update': '修改分类',
  'category.delete': '删除分类', 'sensitive_word.create': '新增敏感词', 'sensitive_word.delete': '删除敏感词',
  'report.resolved': '举报已处理', 'report.rejected': '举报已驳回',
  'comment.status.published': '评论通过', 'comment.status.hidden': '评论隐藏', 'comment.status.deleted': '评论删除',
  'user.status.active': '解除处置', 'user.status.muted': '禁言用户', 'user.status.banned': '封禁用户',
  'novel.create': '新建作品', 'novel.update': '修改作品', 'novel.delete': '删除作品',
  'novel.submit': '提交作品审核', 'novel.cover_update': '更新封面',
  'chapter.create': '新建章节', 'chapter.update': '修改章节', 'chapter.delete': '删除章节',
  'chapter.submit': '提交章节审核',
  'user.register': '注册账号', 'user.login': '登录成功', 'user.login_failed': '登录失败',
  'user.logout': '退出登录', 'user.logout_others': '登出其它设备', 'user.change_password': '修改密码'
};

function layout(ctx, active, ...content) {
  return h('div', { className: 'page-shell wide' },
    pageHead('管理后台', '内容审核、用户治理与站点运营'),
    h('div', { className: 'console-layout' }, consoleNav('admin', active, ctx.user?.role), h('div', {}, ...content))
  );
}

/** 带备注输入的确认框。取消返回 null，确认返回字符串（可能为空）。 */
async function promptNote(ctx, title, { label = '说明', placeholder = '', required = false, confirmText = '提交' } = {}) {
  const area = h('textarea', { attrs: { rows: 4, maxlength: 500, placeholder, 'aria-label': label } });
  const error = h('p', { className: 'field-error' });
  const body = h('div', { className: 'field' }, h('label', { text: label }), area, error);
  for (;;) {
    const ok = await ctx.modal(title, body, { confirmText, danger: false });
    if (!ok) return null;
    const value = area.value.trim();
    if (required && !value) { error.textContent = '此项为必填'; continue; }
    return value;
  }
}

function toolbar(ctx, path, fields) {
  const form = h('form', { className: 'toolbar' }, ...fields, h('button', { className: 'button', type: 'submit', text: '查询' }));
  form.addEventListener('submit', (event) => { event.preventDefault(); ctx.navigate(`${path}${queryString(formValues(form))}`); });
  return form;
}

function pageNav(ctx, data, target) {
  return pagination(data, (page) => {
    const next = new URL(target || ctx.url, location.origin);
    next.searchParams.set('page', page);
    ctx.navigate(next.pathname + next.search);
  });
}

/* ---------- 管理概览 ---------- */

const OVERVIEW_CARDS = [
  ['users', '注册用户'], ['authors', '活跃作者'], ['novels', '已发布作品'], ['chapters', '已发布章节'],
  ['words', '总字数'], ['views', '累计阅读'], ['viewsToday', '今日阅读'], ['comments', '评论总数']
];

export async function adminOverviewView(ctx) {
  const data = await api.get('/api/admin/overview', { signal: ctx.signal });
  const overview = data.overview || {};

  const cards = h('div', { className: 'summary-grid' });
  for (const [key, label] of OVERVIEW_CARDS) {
    cards.append(h('div', { className: 'card summary-card' }, h('span', { text: label }), h('strong', { text: formatNumber(overview[key]) })));
  }

  const queue = h('div', { className: 'summary-grid' });
  const pendingItems = [
    ['pendingNovels', '待审作品', '/admin/review?status=pending'],
    ['pendingChapters', '待审章节', '/admin/review?tab=chapters'],
    ['pendingComments', '待审评论', '/admin/comments?status=pending'],
    ['openReports', '待处理举报', '/admin/reports?status=open']
  ];
  for (const [key, label, href] of pendingItems) {
    const count = Number(overview[key] || 0);
    queue.append(h('a', { className: `card summary-card queue ${count ? 'attention' : ''}`, href, dataset: { link: '' } },
      h('span', { text: label }), h('strong', { text: formatNumber(count) })));
  }

  const novelRows = (data.pendingNovels || []).map((novel) => [
    h('div', {}, h('strong', { text: novel.title }), h('small', { className: 'muted', text: `${novel.author?.displayName || ''} · ${formatNumber(novel.wordCount)} 字` })),
    relativeTime(novel.updatedAt),
    h('a', { className: 'button small secondary', href: '/admin/review?status=pending', dataset: { link: '' }, text: '去审核' })
  ]);
  const chapterRows = (data.pendingChapters || []).map((chapter) => [
    h('div', {}, h('strong', { text: chapter.title }), h('small', { className: 'muted', text: `《${chapter.novelTitle || ''}》第 ${chapter.indexNo} 章` })),
    relativeTime(chapter.updatedAt),
    h('a', { className: 'button small secondary', href: `/admin/review/chapters/${chapter.id}`, dataset: { link: '' }, text: '去审核' })
  ]);
  const reportRows = (data.reports || []).map((item) => [
    h('div', {}, h('strong', { text: `${TARGET_TYPES[item.targetType] || item.targetType}：${item.target?.title || '（已删除）'}` }), h('small', { className: 'muted', text: REPORT_REASONS[item.reason] || item.reason })),
    relativeTime(item.createdAt),
    h('a', { className: 'button small secondary', href: '/admin/reports', dataset: { link: '' }, text: '去处理' })
  ]);

  const maintenance = h('button', { className: 'button secondary', type: 'button', text: '执行数据库维护' });
  maintenance.addEventListener('click', async () => {
    if (!await ctx.confirm('数据库维护', '将执行 WAL 检查点、过期会话清理与索引优化。执行期间站点仍可访问。')) return;
    maintenance.disabled = true;
    try {
      const result = await api.post('/api/admin/maintenance', {});
      ctx.toast(`维护完成，清理会话 ${result.result?.sessions ?? 0} 条`);
    } catch (error) { ctx.toast(error.message, 'error'); } finally { maintenance.disabled = false; }
  });

  return layout(ctx, '/admin',
    cards,
    h('section', { className: 'section' }, h('div', { className: 'section-head' }, h('h2', { text: '待处理事项' })), queue),
    h('section', { className: 'card panel' }, h('div', { className: 'section-head' }, h('h2', { text: '近 30 日站点阅读趋势' })), data.trend?.length ? chart(data.trend, 'views') : emptyState('暂无数据')),
    h('section', { className: 'card panel' }, h('div', { className: 'section-head' }, h('h2', { text: '待审作品' }), h('a', { className: 'text-link', href: '/admin/review', dataset: { link: '' }, text: '全部审核 →' })),
      novelRows.length ? dataTable(['作品', '提交时间', '操作'], novelRows) : emptyState('没有待审作品')),
    h('section', { className: 'card panel' }, h('div', { className: 'section-head' }, h('h2', { text: '待审章节' })),
      chapterRows.length ? dataTable(['章节', '提交时间', '操作'], chapterRows) : emptyState('没有待审章节')),
    h('section', { className: 'card panel' }, h('div', { className: 'section-head' }, h('h2', { text: '待处理举报' })),
      reportRows.length ? dataTable(['举报对象', '提交时间', '操作'], reportRows) : emptyState('没有待处理举报')),
    ctx.user?.role === 'admin' ? h('section', { className: 'card panel' }, h('h2', { text: '系统维护' }), h('p', { className: 'muted', text: '服务端每小时自动执行一次；此处可手动触发。' }), h('div', { className: 'page-actions' }, maintenance)) : null
  );
}

/* ---------- 内容审核：作品 + 章节 ---------- */

async function reviewNovel(ctx, novel, status) {
  const titles = { approved: '通过审核', rejected: '驳回作品', removed: '下架作品' };
  const note = await promptNote(ctx, `${titles[status]}《${novel.title}》`, {
    label: status === 'approved' ? '审核备注（可选）' : '原因（必填，将通知作者）',
    required: status !== 'approved',
    confirmText: titles[status]
  });
  if (note === null) return false;
  try {
    await api.post(`/api/admin/novels/${novel.id}/review`, { status, note });
    ctx.toast(`已${titles[status]}`);
    ctx.refresh();
    return true;
  } catch (error) { ctx.toast(error.message, 'error'); return false; }
}

function novelReviewPanel(ctx, data, status) {
  const rows = (data.items || []).map((novel) => [
    h('div', {},
      h('a', { href: `/novel/${encodeURIComponent(novel.slug)}`, dataset: { link: '' }, text: novel.title }),
      h('small', { className: 'muted', text: `${novel.author?.displayName || novel.author?.username || ''} · ${novel.category?.name || '未分类'} · ${(novel.tags || []).join(' / ') || '无标签'}` }),
      novel.synopsis ? h('small', { className: 'muted clamp-2', text: novel.synopsis }) : null,
      novel.reviewNote ? h('small', { className: 'muted', text: `上次意见：${novel.reviewNote}` }) : null
    ),
    statusBadge(novel.reviewStatus),
    `${formatNumber(novel.chapterCount)} 章 / ${formatNumber(novel.wordCount)} 字`,
    relativeTime(novel.updatedAt),
    h('div', { className: 'list-row-actions' },
      novel.reviewStatus !== 'approved' ? h('button', { className: 'button small', type: 'button', text: '通过', on: { click: () => reviewNovel(ctx, novel, 'approved') } }) : null,
      novel.reviewStatus === 'pending' ? h('button', { className: 'button small secondary', type: 'button', text: '驳回', on: { click: () => reviewNovel(ctx, novel, 'rejected') } }) : null,
      novel.reviewStatus === 'approved' ? h('button', { className: 'text-link danger', type: 'button', text: '下架', on: { click: () => reviewNovel(ctx, novel, 'removed') } }) : null,
      novel.reviewStatus === 'approved' && ctx.user?.role === 'admin' ? h('button', {
        className: 'text-link', type: 'button', text: novel.featured ? '取消精选' : '设为精选',
        on: { click: async (event) => {
          event.currentTarget.disabled = true;
          try { await api.post(`/api/admin/novels/${novel.id}/featured`, { featured: !novel.featured }); ctx.toast(novel.featured ? '已取消精选' : '已设为精选'); ctx.refresh(); }
          catch (error) { ctx.toast(error.message, 'error'); event.currentTarget.disabled = false; }
        } }
      }) : null
    )
  ]);
  const filters = toolbar(ctx, '/admin/review', [
    field('q', '搜索', { type: 'search', value: ctx.url.searchParams.get('q') || '', placeholder: '作品名或作者' }),
    field('status', '审核状态', { type: 'select', value: status, options: [
      { value: 'pending', label: '待审核' }, { value: 'approved', label: '已发布' },
      { value: 'rejected', label: '未通过' }, { value: 'removed', label: '已下架' }, { value: 'draft', label: '草稿' }
    ] })
  ]);
  const panel = h('section', { className: 'card panel' },
    h('div', { className: 'section-head' }, h('h2', { text: `作品审核 · ${formatNumber(data.total)}` })),
    filters,
    rows.length ? dataTable(['作品', '状态', '体量', '更新', '操作'], rows) : emptyState('没有符合条件的作品')
  );
  const pages = pageNav(ctx, data, '/admin/review');
  if (pages) panel.append(pages);
  return panel;
}

function chapterReviewPanel(ctx, data) {
  const rows = (data.items || []).map((chapter) => [
    h('div', {},
      h('a', { href: `/admin/review/chapters/${chapter.id}`, dataset: { link: '' }, text: chapter.title }),
      h('small', { className: 'muted', text: `《${chapter.novelTitle || ''}》第 ${chapter.indexNo} 章 · ${chapter.authorUsername || ''}` })
    ),
    `${formatNumber(chapter.wordCount)} 字`,
    relativeTime(chapter.updatedAt),
    h('a', { className: 'button small secondary', href: `/admin/review/chapters/${chapter.id}`, dataset: { link: '' }, text: '查看正文' })
  ]);
  const panel = h('section', { className: 'card panel' },
    h('div', { className: 'section-head' }, h('h2', { text: `章节审核 · ${formatNumber(data.total)}` })),
    rows.length ? dataTable(['章节', '字数', '提交时间', '操作'], rows) : emptyState('没有待审章节')
  );
  const pages = pageNav(ctx, data, '/admin/review?tab=chapters');
  if (pages) panel.append(pages);
  return panel;
}

export async function adminReviewView(ctx) {
  const tab = ctx.url.searchParams.get('tab') === 'chapters' ? 'chapters' : 'novels';
  const page = ctx.url.searchParams.get('page') || 1;
  const status = ctx.url.searchParams.get('status') || 'pending';
  const tabs = h('nav', { className: 'tab-bar', attrs: { 'aria-label': '审核类型' } },
    h('a', { href: '/admin/review', dataset: { link: '' }, className: tab === 'novels' ? 'active' : '', text: '作品' }),
    h('a', { href: '/admin/review?tab=chapters', dataset: { link: '' }, className: tab === 'chapters' ? 'active' : '', text: '章节' })
  );
  if (tab === 'chapters') {
    const data = await api.get(`/api/admin/chapters${queryString({ page })}`, { signal: ctx.signal });
    return layout(ctx, '/admin/review', tabs, chapterReviewPanel(ctx, data));
  }
  const data = await api.get(`/api/admin/novels${queryString({ page, status, q: ctx.url.searchParams.get('q') || '' })}`, { signal: ctx.signal });
  return layout(ctx, '/admin/review', tabs, novelReviewPanel(ctx, data, status));
}

export async function adminChapterReviewView(ctx, id) {
  const data = await api.get(`/api/admin/chapters/${encodeURIComponent(id)}`, { signal: ctx.signal });
  const chapter = data.chapter;
  const act = async (status) => {
    const titles = { approved: '通过并发布', rejected: '驳回章节', removed: '下架章节' };
    const note = await promptNote(ctx, titles[status], {
      label: status === 'approved' ? '备注（可选）' : '原因（必填，将通知作者）',
      required: status !== 'approved',
      confirmText: titles[status]
    });
    if (note === null) return;
    try {
      await api.post(`/api/admin/chapters/${chapter.id}/review`, { status, note });
      ctx.toast(`已${titles[status]}`);
      ctx.navigate('/admin/review?tab=chapters');
    } catch (error) { ctx.toast(error.message, 'error'); }
  };
  const actions = h('div', { className: 'page-actions' },
    chapter.reviewStatus !== 'approved' ? h('button', { className: 'button', type: 'button', text: '通过并发布', on: { click: () => act('approved') } }) : null,
    chapter.reviewStatus === 'pending' ? h('button', { className: 'button secondary', type: 'button', text: '驳回', on: { click: () => act('rejected') } }) : null,
    chapter.reviewStatus === 'approved' ? h('button', { className: 'button danger', type: 'button', text: '下架', on: { click: () => act('removed') } }) : null
  );
  return layout(ctx, '/admin/review',
    h('div', { className: 'section-head' },
      h('a', { className: 'text-link', href: '/admin/review?tab=chapters', dataset: { link: '' }, text: '← 返回章节审核' }),
      actions
    ),
    h('section', { className: 'card panel' },
      h('h2', { text: chapter.title }),
      h('p', { className: 'muted', text: `《${data.novel?.title || ''}》第 ${chapter.indexNo} 章 · ${chapter.volumeTitle || '无分卷'} · ${formatNumber(chapter.wordCount)} 字 · 提交于 ${formatDate(chapter.updatedAt, true)}` }),
      statusBadge(chapter.reviewStatus),
      data.novel?.slug ? h('p', {}, h('a', { className: 'text-link', href: `/novel/${encodeURIComponent(data.novel.slug)}`, dataset: { link: '' }, text: '查看作品详情 →' })) : null
    ),
    chapter.authorNote ? h('section', { className: 'card panel' }, h('h3', { text: '作者说' }), h('p', { className: 'preserve', text: chapter.authorNote })) : null,
    // 审核视图故意展示原始 Markdown 源码，便于发现隐藏链接等内容。
    h('section', { className: 'card panel' }, h('h3', { text: '正文原文（Markdown）' }), h('pre', { className: 'source-view', text: chapter.content || '' }))
  );
}

/* ---------- 评论管理 ---------- */

const COMMENT_STATUS_ACTIONS = [
  ['published', '通过'], ['hidden', '隐藏'], ['pending', '转待审'], ['removed', '删除']
];

export async function adminCommentsView(ctx) {
  const status = ctx.url.searchParams.get('status') || 'pending';
  const page = ctx.url.searchParams.get('page') || 1;
  const data = await api.get(`/api/admin/comments${queryString({ status, page })}`, { signal: ctx.signal });

  const setStatus = async (item, next, button) => {
    if (next === 'removed' && !await ctx.confirm('删除评论', '删除后读者将无法看到这条评论，确定继续吗？')) return;
    button.disabled = true;
    try {
      await api.post(`/api/admin/comments/${item.id}/status`, { status: next });
      ctx.toast('评论状态已更新');
      ctx.refresh();
    } catch (error) { ctx.toast(error.message, 'error'); button.disabled = false; }
  };

  const rows = (data.items || []).map((item) => [
    h('div', {},
      h('strong', { text: item.author?.displayName || item.author?.username || '（已注销）' }),
      h('small', { className: 'muted', text: `${labels[item.author?.role] || ''} · ${formatDate(item.createdAt, true)}` })
    ),
    h('div', {},
      h('p', { className: 'preserve', text: item.content }),
      item.flaggedWords ? h('small', { className: 'muted danger', text: `命中敏感词：${item.flaggedWords}` }) : null
    ),
    h('div', {},
      item.novelSlug ? h('a', { href: `/novel/${encodeURIComponent(item.novelSlug)}#comments`, dataset: { link: '' }, text: `《${item.novelTitle || ''}》` }) : h('span', { text: item.novelTitle || '—' }),
      item.chapterIndex ? h('small', { className: 'muted', text: `第 ${item.chapterIndex} 章` }) : null
    ),
    statusBadge(item.status),
    h('div', { className: 'list-row-actions' },
      ...COMMENT_STATUS_ACTIONS.filter(([value]) => value !== item.status).map(([value, text]) => h('button', {
        className: value === 'removed' ? 'text-link danger' : 'text-link', type: 'button', text,
        on: { click: (event) => setStatus(item, value, event.currentTarget) }
      }))
    )
  ]);

  const filters = toolbar(ctx, '/admin/comments', [
    field('status', '评论状态', { type: 'select', value: status, options: [
      { value: 'pending', label: '待审核' }, { value: 'published', label: '已发布' },
      { value: 'hidden', label: '已隐藏' }, { value: 'removed', label: '已删除' }
    ] })
  ]);

  const panel = h('section', { className: 'card panel' },
    h('div', { className: 'section-head' }, h('h2', { text: `评论管理 · ${formatNumber(data.total)}` })),
    filters,
    rows.length ? dataTable(['评论者', '内容', '所属作品', '状态', '操作'], rows) : emptyState('没有符合条件的评论')
  );
  const pages = pageNav(ctx, data, '/admin/comments');
  if (pages) panel.append(pages);
  return layout(ctx, '/admin/comments', panel);
}

/* ---------- 举报处理 ---------- */

export async function adminReportsView(ctx) {
  const params = ctx.url.searchParams;
  const status = params.get('status') || 'open';
  const targetType = params.get('targetType') || '';
  const data = await api.get(`/api/admin/reports${queryString({ status, targetType, page: params.get('page') || 1 })}`, { signal: ctx.signal });

  const resolve = async (item, next) => {
    const note = await promptNote(ctx, next === 'resolved' ? '标记为已处理' : '驳回举报', {
      label: '处理说明（可选，仅管理端可见）',
      confirmText: next === 'resolved' ? '标记已处理' : '驳回'
    });
    if (note === null) return;
    try {
      await api.post(`/api/admin/reports/${item.id}/resolve`, { status: next, note });
      ctx.toast('举报已归档');
      ctx.refresh();
    } catch (error) { ctx.toast(error.message, 'error'); }
  };

  const rows = (data.items || []).map((item) => [
    h('div', {},
      h('strong', { text: TARGET_TYPES[item.targetType] || item.targetType }),
      item.target
        ? h('a', { href: safeInternalHref(item.target.link), dataset: { link: '' }, text: item.target.title || '（无标题）' })
        : h('small', { className: 'muted', text: '目标已删除' }),
      item.target?.status ? h('small', { className: 'muted', text: `当前状态：${labels[item.target.status] || item.target.status}` }) : null
    ),
    h('div', {},
      h('strong', { text: REPORT_REASONS[item.reason] || item.reason }),
      item.detail ? h('small', { className: 'muted preserve', text: item.detail }) : null
    ),
    h('div', {}, h('span', { text: item.reporter }), h('small', { className: 'muted', text: formatDate(item.createdAt, true) })),
    h('div', {}, statusBadge(item.status), item.handleNote ? h('small', { className: 'muted preserve', text: `处理说明：${item.handleNote}` }) : null, item.handler ? h('small', { className: 'muted', text: `处理人 ${item.handler}` }) : null),
    h('div', { className: 'list-row-actions' },
      item.status === 'open' ? h('button', { className: 'button small', type: 'button', text: '已处理', on: { click: () => resolve(item, 'resolved') } }) : null,
      item.status === 'open' ? h('button', { className: 'text-link', type: 'button', text: '驳回', on: { click: () => resolve(item, 'rejected') } }) : null
    )
  ]);

  const filters = toolbar(ctx, '/admin/reports', [
    field('status', '处理状态', { type: 'select', value: status, options: [
      { value: 'open', label: '待处理' }, { value: 'resolved', label: '已处理' }, { value: 'rejected', label: '已驳回' }
    ] }),
    field('targetType', '举报对象', { type: 'select', value: targetType, options: [
      { value: '', label: '全部类型' }, ...Object.entries(TARGET_TYPES).map(([value, label]) => ({ value, label }))
    ] })
  ]);

  const panel = h('section', { className: 'card panel' },
    h('div', { className: 'section-head' }, h('h2', { text: `举报处理 · ${formatNumber(data.total)}` })),
    filters,
    rows.length ? dataTable(['举报对象', '理由', '举报人', '状态', '操作'], rows) : emptyState('没有符合条件的举报')
  );
  const pages = pageNav(ctx, data, '/admin/reports');
  if (pages) panel.append(pages);
  return layout(ctx, '/admin/reports', panel);
}

/* ---------- 用户管理 ---------- */

const USER_ROLE_OPTIONS = [
  { value: 'reader', label: '读者' }, { value: 'author', label: '作者' },
  { value: 'moderator', label: '版主' }, { value: 'admin', label: '管理员' }
];

export async function adminUsersView(ctx) {
  const params = ctx.url.searchParams;
  const data = await api.get(`/api/admin/users${queryString({
    page: params.get('page') || 1, role: params.get('role') || '', status: params.get('status') || '', q: params.get('q') || ''
  })}`, { signal: ctx.signal });

  const changeRole = async (user, select) => {
    const role = select.value;
    if (role === user.role) return;
    if (!await ctx.confirm('调整角色', `将 ${user.username} 的角色从「${labels[user.role]}」改为「${labels[role]}」？`)) {
      select.value = user.role;
      return;
    }
    select.disabled = true;
    try { await api.post(`/api/admin/users/${user.id}/role`, { role }); ctx.toast('角色已更新'); ctx.refresh(); }
    catch (error) { ctx.toast(error.message, 'error'); select.value = user.role; select.disabled = false; }
  };

  const changeStatus = async (user, status) => {
    const titles = { active: '恢复正常', muted: '禁言', banned: '封禁' };
    const note = await promptNote(ctx, `${titles[status]} ${user.username}`, {
      label: status === 'active' ? '备注（可选）' : '原因（必填）',
      required: status !== 'active',
      confirmText: titles[status]
    });
    if (note === null) return;
    try { await api.post(`/api/admin/users/${user.id}/status`, { status, reason: note }); ctx.toast(`已${titles[status]}`); ctx.refresh(); }
    catch (error) { ctx.toast(error.message, 'error'); }
  };

  const rows = (data.items || []).map((user) => {
    const self = user.id === ctx.user?.id;
    const roleSelect = h('select', { attrs: { 'aria-label': `${user.username} 的角色`, disabled: self } });
    for (const option of USER_ROLE_OPTIONS) roleSelect.append(h('option', { value: option.value, text: option.label, selected: option.value === user.role }));
    roleSelect.addEventListener('change', () => changeRole(user, roleSelect));
    return [
      h('div', {},
        h('a', { href: `/author/${encodeURIComponent(user.username)}`, dataset: { link: '' }, text: user.displayName || user.username }),
        h('small', { className: 'muted', text: `@${user.username}${self ? ' · 当前账号' : ''}` }),
        user.email ? h('small', { className: 'muted', text: user.email }) : null
      ),
      roleSelect,
      h('div', {}, statusBadge(user.status), user.banReason ? h('small', { className: 'muted preserve', text: user.banReason }) : null),
      `${formatNumber(user.novelCount)} 作品 / ${formatNumber(user.commentCount)} 评论`,
      h('div', {}, h('span', { text: user.lastLoginAt ? relativeTime(user.lastLoginAt) : '从未登录' }), h('small', { className: 'muted', text: `${formatDate(user.createdAt)} 注册` })),
      self ? h('small', { className: 'muted', text: '不可操作自身' }) : h('div', { className: 'list-row-actions' },
        user.status !== 'active' ? h('button', { className: 'text-link', type: 'button', text: '恢复', on: { click: () => changeStatus(user, 'active') } }) : null,
        user.status !== 'muted' ? h('button', { className: 'text-link', type: 'button', text: '禁言', on: { click: () => changeStatus(user, 'muted') } }) : null,
        user.status !== 'banned' ? h('button', { className: 'text-link danger', type: 'button', text: '封禁', on: { click: () => changeStatus(user, 'banned') } }) : null
      )
    ];
  });

  const filters = toolbar(ctx, '/admin/users', [
    field('q', '搜索', { type: 'search', value: params.get('q') || '', placeholder: '用户名、昵称或邮箱' }),
    field('role', '角色', { type: 'select', value: params.get('role') || '', options: [{ value: '', label: '全部角色' }, ...USER_ROLE_OPTIONS] }),
    field('status', '状态', { type: 'select', value: params.get('status') || '', options: [
      { value: '', label: '全部状态' }, { value: 'active', label: '正常' }, { value: 'muted', label: '禁言' }, { value: 'banned', label: '封禁' }
    ] })
  ]);

  const panel = h('section', { className: 'card panel' },
    h('div', { className: 'section-head' }, h('h2', { text: `用户管理 · ${formatNumber(data.total)}` })),
    h('p', { className: 'muted', text: '角色越高权限越大：作者可创建作品，版主可审核内容，管理员可管理用户与站点设置。系统会阻止降级最后一个管理员。' }),
    filters,
    rows.length ? dataTable(['用户', '角色', '状态', '数据', '登录', '操作'], rows) : emptyState('没有符合条件的用户')
  );
  const pages = pageNav(ctx, data, '/admin/users');
  if (pages) panel.append(pages);
  return layout(ctx, '/admin/users', panel);
}

/* ---------- 分类管理 ---------- */

export async function adminCategoriesView(ctx) {
  const data = await api.get('/api/admin/categories', { signal: ctx.signal });

  const createForm = h('form', { className: 'card panel' },
    h('h2', { text: '新建分类' }),
    h('div', { className: 'form-grid' },
      field('name', '分类名', { attrs: { required: true, minlength: 2, maxlength: 30 } }),
      field('slug', '标识（可选）', { attrs: { maxlength: 40, pattern: '[a-z0-9]+(-[a-z0-9]+)*' }, hint: '仅小写字母、数字与短横线；留空按分类名生成。' }),
      field('sortOrder', '排序值', { type: 'number', value: '0', attrs: { min: 0, max: 10000 }, hint: '数值越小越靠前。' }),
      field('description', '分类说明', { className: 'full', type: 'textarea', attrs: { maxlength: 200 } })
    ),
    h('div', { className: 'form-actions' }, h('button', { className: 'button', type: 'submit', text: '创建分类' }))
  );
  createForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = formValues(createForm);
    setFormBusy(createForm, true, '创建中…');
    try { await api.post('/api/admin/categories', values); ctx.toast('分类已创建'); ctx.refresh(); }
    catch (error) { ctx.toast(error.message, 'error'); setFormBusy(createForm, false); }
  });

  const rows = (data.items || []).map((item) => {
    const editRow = h('form', { className: 'inline-form' },
      h('input', { attrs: { name: 'name', value: item.name, required: true, maxlength: 30, 'aria-label': '分类名' } }),
      h('input', { attrs: { name: 'slug', value: item.slug, required: true, maxlength: 40, 'aria-label': '标识' } }),
      h('input', { attrs: { name: 'sortOrder', type: 'number', value: item.sortOrder, min: 0, max: 10000, 'aria-label': '排序值' } }),
      h('button', { className: 'button small', type: 'submit', text: '保存' })
    );
    editRow.addEventListener('submit', async (event) => {
      event.preventDefault();
      const values = formValues(editRow);
      setFormBusy(editRow, true, '保存中…');
      try { await api.patch(`/api/admin/categories/${item.id}`, values); ctx.toast('分类已更新'); ctx.refresh(); }
      catch (error) { ctx.toast(error.message, 'error'); setFormBusy(editRow, false); }
    });
    return [
      editRow,
      `${formatNumber(item.novelCount)} 部作品`,
      h('div', {},
        h('a', { className: 'text-link', href: `/library?category=${encodeURIComponent(item.slug)}`, dataset: { link: '' }, text: '查看' }),
        h('button', { className: 'text-link danger', type: 'button', text: '删除', on: { click: async () => {
          if (!await ctx.confirm('删除分类', `删除「${item.name}」后，该分类下的 ${item.novelCount} 部作品将变为未分类。确定继续吗？`)) return;
          try { await api.delete(`/api/admin/categories/${item.id}`); ctx.toast('分类已删除'); ctx.refresh(); }
          catch (error) { ctx.toast(error.message, 'error'); }
        } } })
      )
    ];
  });

  return layout(ctx, '/admin/categories',
    h('section', { className: 'card panel' },
      h('div', { className: 'section-head' }, h('h2', { text: `分类管理 · ${data.items?.length || 0}` })),
      rows.length ? dataTable(['分类 / 标识 / 排序', '作品数', '操作'], rows) : emptyState('还没有分类')
    ),
    createForm
  );
}

/* ---------- 敏感词 ---------- */

const WORD_ACTIONS = {
  block: '直接拦截', review: '转人工审核', mask: '替换为 ●'
};

export async function adminSensitiveWordsView(ctx) {
  const data = await api.get('/api/admin/sensitive-words', { signal: ctx.signal });
  const words = data.items || [];

  const createForm = h('form', { className: 'card panel' },
    h('h2', { text: '新增敏感词' }),
    h('div', { className: 'form-grid' },
      field('word', '词条', { attrs: { required: true, minlength: 2, maxlength: 50 }, hint: '匹配时会忽略大小写、全半角、空格与标点，无需重复添加变体。' }),
      field('action', '命中动作', { type: 'select', value: 'review', options: Object.entries(WORD_ACTIONS).map(([value, label]) => ({ value, label })) }),
      field('label', '分类标签', { attrs: { maxlength: 30 }, placeholder: '如：广告 / 违法' })
    ),
    h('div', { className: 'form-actions' }, h('button', { className: 'button', type: 'submit', text: '添加' }))
  );
  createForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = formValues(createForm);
    setFormBusy(createForm, true, '添加中…');
    try { await api.post('/api/admin/sensitive-words', values); ctx.toast('敏感词已添加，已即时生效'); ctx.refresh(); }
    catch (error) { ctx.toast(error.message, 'error'); setFormBusy(createForm, false); }
  });

  const groups = new Map();
  for (const item of words) {
    const key = item.label || '未分类';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }

  const list = h('div', { className: 'word-groups' });
  for (const [label, items] of groups) {
    const group = h('section', { className: 'word-group' }, h('h3', { text: `${label} · ${items.length}` }));
    for (const item of items) {
      group.append(h('span', { className: `word-chip ${item.action}` },
        h('span', { text: item.word }),
        h('small', { text: WORD_ACTIONS[item.action] || item.action }),
        h('button', { className: 'icon-button', type: 'button', text: '×', attrs: { 'aria-label': `删除敏感词 ${item.word}` }, on: { click: async (event) => {
          if (!await ctx.confirm('删除敏感词', `确定不再拦截「${item.word}」吗？`)) return;
          event.currentTarget.disabled = true;
          try { await api.delete(`/api/admin/sensitive-words/${item.id}`); ctx.toast('已删除'); ctx.refresh(); }
          catch (error) { ctx.toast(error.message, 'error'); event.currentTarget.disabled = false; }
        } } })
      ));
    }
    list.append(group);
  }

  return layout(ctx, '/admin/sensitive-words',
    h('section', { className: 'card panel' },
      h('div', { className: 'section-head' }, h('h2', { text: `敏感词库 · ${words.length}` })),
      h('p', { className: 'muted', text: '「直接拦截」会阻止提交；「转人工审核」会让内容进入待审队列；「替换」会把命中词打码后照常发布。修改后立即对新提交生效。' }),
      words.length ? list : emptyState('词库为空', '当前不会对任何内容做敏感词拦截。')
    ),
    createForm
  );
}

/* ---------- 站点设置 ---------- */

const SETTING_GROUPS = [
  {
    title: '站点信息',
    fields: [
      ['siteName', '站点名称', { attrs: { required: true, maxlength: 40 } }],
      ['tagline', '副标题', { attrs: { maxlength: 80 } }],
      ['contactEmail', '联系邮箱', { type: 'email', attrs: { maxlength: 120 } }],
      ['icpNumber', '备案号', { attrs: { maxlength: 60 } }],
      ['description', '站点简介', { className: 'full', type: 'textarea', attrs: { maxlength: 500 } }],
      ['footerText', '页脚文字', { className: 'full', type: 'textarea', attrs: { maxlength: 500 } }]
    ]
  },
  {
    title: '注册与权限',
    fields: [
      ['allowRegistration', '开放注册', { type: 'bool', hint: '关闭后仅管理员可创建账号。' }],
      ['autoGrantAuthor', '注册即获得作者权限', { type: 'bool', hint: '关闭后需管理员手动授予作者角色。' }]
    ]
  },
  {
    title: '内容审核',
    fields: [
      ['requireNovelApproval', '新作品需审核', { type: 'bool', hint: '关闭后作品提交即公开发布。' }],
      ['requireChapterApproval', '新章节需审核', { type: 'bool', hint: '连载站点通常关闭，仅靠敏感词兜底。' }],
      ['requireCommentApproval', '评论需先审核', { type: 'bool' }],
      ['allowComments', '允许评论', { type: 'bool' }],
      ['allowRatings', '允许评分', { type: 'bool' }]
    ]
  },
  {
    title: '内容限制',
    fields: [
      ['chapterMinWords', '章节最少字数', { type: 'number', attrs: { min: 0, max: 5000 } }],
      ['chapterMaxChars', '章节最多字符', { type: 'number', attrs: { min: 1000, max: 200000 } }],
      ['coverMaxFileSize', '封面大小上限（字节）', { type: 'number', attrs: { min: 65536, max: 8388608 }, hint: '64KB — 8MB。' }],
      ['homeFeaturedLimit', '首页精选数量', { type: 'number', attrs: { min: 4, max: 24 } }]
    ]
  },
  {
    title: '外部书源',
    fields: [
      ['enableExternalSources', '开启外部书源', {
        type: 'bool',
        hint: '开启后站内新增「书源」入口，可浏览维基文库等公版作品。外部内容不入库、不进榜单与站内搜索。公版界定各国不同，开启前请确认所在地法规。'
      }]
    ]
  }
];

const BOOL_KEYS = new Set(SETTING_GROUPS.flatMap((group) => group.fields.filter(([, , options]) => options?.type === 'bool').map(([key]) => key)));
const NUMBER_KEYS = new Set(SETTING_GROUPS.flatMap((group) => group.fields.filter(([, , options]) => options?.type === 'number').map(([key]) => key)));

function boolField(key, label, current, hint) {
  const input = h('input', { attrs: { type: 'checkbox', id: `field-${key}`, name: key, checked: Boolean(current) } });
  return h('div', { className: 'field switch' },
    h('label', { attrs: { for: `field-${key}` } }, input, h('span', { text: label })),
    hint ? h('p', { className: 'hint', text: hint }) : null
  );
}

export async function adminSettingsView(ctx) {
  const data = await api.get('/api/admin/settings', { signal: ctx.signal });
  const settings = data.settings || {};

  const form = h('form', {});
  for (const group of SETTING_GROUPS) {
    const grid = h('div', { className: 'form-grid' });
    for (const [key, label, options = {}] of group.fields) {
      grid.append(options.type === 'bool'
        ? boolField(key, label, settings[key], options.hint)
        : field(key, label, { ...options, value: settings[key] ?? '' }));
    }
    form.append(h('section', { className: 'card panel' }, h('h2', { text: group.title }), grid));
  }
  form.append(h('div', { className: 'form-actions sticky' },
    h('button', { className: 'button secondary', type: 'reset', text: '还原本次修改' }),
    h('button', { className: 'button', type: 'submit', text: '保存设置' })
  ));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const payload = {};
    for (const group of SETTING_GROUPS) {
      for (const [key] of group.fields) {
        if (BOOL_KEYS.has(key)) payload[key] = form.elements[key].checked;
        else if (NUMBER_KEYS.has(key)) payload[key] = Number(form.elements[key].value);
        else payload[key] = form.elements[key].value;
      }
    }
    setFormBusy(form, true, '保存中…');
    try {
      const result = await api.patch('/api/admin/settings', payload);
      ctx.toast('站点设置已保存');
      // 站点名称、注册开关等会影响全站外壳，就地同步一份公开设置。
      if (result.public && ctx.site) Object.assign(ctx.site, result.public);
      setFormBusy(form, false);
      ctx.refresh();
    } catch (error) { ctx.toast(error.message, 'error'); setFormBusy(form, false); }
  });

  return layout(ctx, '/admin/settings',
    h('p', { className: 'muted', text: '设置立即生效，无需重启容器。环境变量 SITE_NAME、ALLOW_REGISTRATION、COVER_MAX_FILE_SIZE 只作为首次启动的初始值。' }),
    form
  );
}

/* ---------- 审计日志 ---------- */

export async function adminAuditView(ctx) {
  const params = ctx.url.searchParams;
  const data = await api.get(`/api/admin/audit${queryString({ page: params.get('page') || 1, action: params.get('action') || '' })}`, { signal: ctx.signal });

  const rows = (data.items || []).map((entry) => [
    formatDate(entry.createdAt, true),
    entry.actor,
    h('div', {}, h('strong', { text: AUDIT_ACTIONS[entry.action] || entry.action }), h('small', { className: 'muted', text: entry.action })),
    h('div', {},
      h('span', { text: TARGET_TYPES[entry.targetType] || entry.targetType || '—' }),
      entry.targetId ? h('small', { className: 'muted mono', text: entry.targetId }) : null
    ),
    entry.detail && typeof entry.detail === 'object'
      ? h('pre', { className: 'source-view small', text: JSON.stringify(entry.detail, null, 1) })
      : h('span', { text: entry.detail || '—' }),
    h('small', { className: 'muted mono', text: entry.ip || '—' })
  ]);

  const filters = toolbar(ctx, '/admin/audit', [
    field('action', '动作过滤', { type: 'search', value: params.get('action') || '', placeholder: '如 novel.review.approved' })
  ]);

  const panel = h('section', { className: 'card panel' },
    h('div', { className: 'section-head' }, h('h2', { text: `审计日志 · ${formatNumber(data.total)}` })),
    h('p', { className: 'muted', text: '记录所有管理操作，保留 365 天。' }),
    filters,
    rows.length ? dataTable(['时间', '操作人', '动作', '对象', '详情', '来源 IP'], rows) : emptyState('暂无日志')
  );
  const pages = pageNav(ctx, data, '/admin/audit');
  if (pages) panel.append(pages);
  return layout(ctx, '/admin/audit', panel);
}
