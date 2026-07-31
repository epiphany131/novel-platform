import { api } from '../api.js';
import {
  h, formatNumber, formatDate, relativeTime, labels, cover, emptyState, pagination,
  field, formValues, setFormBusy, queryString, pageHead, consoleNav, statusBadge, dataTable, chart
} from '../ui.js';

function layout(ctx, active, ...content) {
  return h('div', { className: 'page-shell wide' }, pageHead('创作中心', '管理作品、章节与读者反馈'), h('div', { className: 'console-layout' }, consoleNav('studio', active, ctx.user?.role), h('div', {}, ...content)));
}

function valueFromSummary(summary, ...keys) {
  for (const key of keys) if (summary?.[key] !== undefined) return Number(summary[key] || 0);
  return 0;
}

function summaryCards(summary) {
  return h('div', { className: 'summary-grid' },
    h('div', { className: 'card summary-card' }, h('span', { text: '作品总数' }), h('strong', { text: formatNumber(valueFromSummary(summary, 'novels', 'novelCount', 'novel_count')) })),
    h('div', { className: 'card summary-card' }, h('span', { text: '累计字数' }), h('strong', { text: formatNumber(valueFromSummary(summary, 'words', 'wordCount', 'word_count')) })),
    h('div', { className: 'card summary-card' }, h('span', { text: '累计阅读' }), h('strong', { text: formatNumber(valueFromSummary(summary, 'views', 'viewCount', 'view_count')) })),
    h('div', { className: 'card summary-card' }, h('span', { text: '累计收藏' }), h('strong', { text: formatNumber(valueFromSummary(summary, 'favorites', 'favoriteCount', 'favorite_count')) }))
  );
}

/**
 * 单部作品的数据卡片。
 * 不能复用 summaryCards：那一组的第一格是「作品总数」，
 * 而单部作品对象上没有 novelCount，会恒显示 0。
 */
function novelSummaryCards(novel) {
  return h('div', { className: 'summary-grid' },
    h('div', { className: 'card summary-card' }, h('span', { text: '章节数' }), h('strong', { text: formatNumber(novel?.chapterCount) })),
    h('div', { className: 'card summary-card' }, h('span', { text: '累计字数' }), h('strong', { text: formatNumber(novel?.wordCount) })),
    h('div', { className: 'card summary-card' }, h('span', { text: '累计阅读' }), h('strong', { text: formatNumber(novel?.viewCount) })),
    h('div', { className: 'card summary-card' }, h('span', { text: '累计收藏' }), h('strong', { text: formatNumber(novel?.favoriteCount) }))
  );
}

export async function studioOverviewView(ctx) {
  const data = await api.get('/api/studio/overview', { signal: ctx.signal });
  const recent = h('div', { className: 'card panel' });
  if (data.recentNovels?.length) for (const novel of data.recentNovels) recent.append(h('div', { className: 'list-row' },
    h('div', { className: 'list-row-main' }, h('a', { href: `/studio/novels/${novel.id}`, dataset: { link: '' }, text: novel.title }), h('small', { text: `${labels[novel.serialStatus] || novel.serialStatus} · ${formatNumber(novel.wordCount)} 字 · ${relativeTime(novel.updatedAt)}更新` })),
    statusBadge(novel.reviewStatus), h('a', { className: 'button small secondary', href: `/studio/novels/${novel.id}`, dataset: { link: '' }, text: '管理' })
  )); else recent.append(emptyState('还没有作品', '创建你的第一部作品，开始讲述故事。', h('a', { className: 'button', href: '/studio/novels/new', dataset: { link: '' }, text: '创建作品' })));
  const comments = h('div', { className: 'card panel' });
  if (data.recentComments?.length) for (const item of data.recentComments) comments.append(h('article', { className: 'comment' },
    h('div', { className: 'comment-head' }, h('strong', { text: `${item.author?.displayName || item.author?.username} 评论《${item.novelTitle || ''}》` }), h('time', { className: 'muted', text: relativeTime(item.createdAt) })),
    h('div', { className: 'comment-body', text: item.content })
  )); else comments.append(emptyState('暂无新评论'));
  const trend = data.trend?.length ? chart(data.trend, 'views') : emptyState('暂无趋势数据', '作品发布并获得阅读后将在这里显示。');
  return layout(ctx, '/studio',
    summaryCards(data.summary),
    h('section', { className: 'card panel' }, h('div', { className: 'section-head' }, h('h2', { text: '近 30 日阅读趋势' })), trend),
    h('section', { className: 'section' }, h('div', { className: 'section-head' }, h('h2', { text: '最近作品' }), h('a', { className: 'text-link', href: '/studio/novels', dataset: { link: '' }, text: '全部作品 →' })), recent),
    h('section', { className: 'section' }, h('div', { className: 'section-head' }, h('h2', { text: '最新评论' })), comments)
  );
}

export async function studioNovelsView(ctx) {
  const params = ctx.url.searchParams;
  const data = await api.get(`/api/studio/novels${queryString({ page: params.get('page') || 1, status: params.get('status') || '', sort: params.get('sort') || 'updated', q: params.get('q') || '' })}`, { signal: ctx.signal });
  const form = h('form', { className: 'toolbar' },
    field('q', '搜索作品', { className: 'wide', type: 'search', value: params.get('q') || '', placeholder: '输入作品名' }),
    field('status', '审核状态', { type: 'select', value: params.get('status') || '', options: [{ value: '', label: '全部状态' }, { value: 'draft', label: '草稿' }, { value: 'pending', label: '待审核' }, { value: 'approved', label: '已发布' }, { value: 'rejected', label: '未通过' }, { value: 'removed', label: '已下架' }] }),
    field('sort', '排序', { type: 'select', value: params.get('sort') || 'updated', options: [{ value: 'updated', label: '最近更新' }, { value: 'latest', label: '创建时间' }, { value: 'hot', label: '阅读最多' }, { value: 'words', label: '字数最多' }] }),
    h('button', { className: 'button', type: 'submit', text: '查询' })
  );
  form.addEventListener('submit', (event) => { event.preventDefault(); ctx.navigate(`/studio/novels${queryString(formValues(form))}`); });
  const rows = (data.items || []).map((novel) => [
    h('div', {}, h('strong', { text: novel.title }), h('small', { className: 'muted', text: `${novel.penName || novel.author?.displayName || ''} · ${labels[novel.serialStatus] || novel.serialStatus}` })),
    statusBadge(novel.reviewStatus),
    `${formatNumber(novel.chapterCount)} 章`, `${formatNumber(novel.wordCount)} 字`, `${formatNumber(novel.viewCount)} 阅读`, relativeTime(novel.updatedAt),
    h('div', { className: 'list-row-actions' },
      h('a', { className: 'button small secondary', href: `/studio/novels/${novel.id}`, dataset: { link: '' }, text: '管理' }),
      h('a', { className: 'text-link', href: `/novel/${encodeURIComponent(novel.slug)}`, dataset: { link: '' }, text: '预览' })
    )
  ]);
  const content = data.items?.length ? dataTable(['作品', '状态', '章节', '字数', '阅读', '更新', '操作'], rows) : emptyState('没有符合条件的作品', '创建新作品或调整筛选条件。');
  const panel = h('section', { className: 'card panel' }, h('div', { className: 'section-head' }, h('h2', { text: '我的作品' }), h('a', { className: 'button', href: '/studio/novels/new', dataset: { link: '' }, text: '创建作品' })), form, content);
  const pages = pagination(data, (page) => { const next = new URL(ctx.url); next.searchParams.set('page', page); ctx.navigate(next.pathname + next.search); });
  if (pages) panel.append(pages);
  return layout(ctx, '/studio/novels', panel);
}

function novelForm(ctx, novel = null) {
  const creating = !novel;
  const form = h('form', { className: 'card panel' },
    h('h2', { text: creating ? '创建作品' : '作品信息' }),
    h('div', { className: 'form-grid' },
      field('title', '作品名', { value: novel?.title || '', attrs: { required: true, minlength: 2, maxlength: 60 } }),
      field('penName', '笔名', { value: novel?.penName || '', attrs: { maxlength: 30 }, placeholder: ctx.user?.displayName || '' }),
      field('categoryId', '分类', { type: 'select', value: novel?.categoryId || '', options: [{ value: '', label: '暂不选择' }, ...(ctx.site?.categories || []).map((item) => ({ value: item.id, label: item.name }))] }),
      field('serialStatus', '连载状态', { type: 'select', value: novel?.serialStatus || 'serializing', options: [{ value: 'serializing', label: '连载中' }, { value: 'completed', label: '已完结' }, { value: 'paused', label: '暂停更新' }] }),
      field('tags', '标签', { className: 'full', value: (novel?.tags || []).join(', '), attrs: { maxlength: 200 }, hint: '使用逗号分隔，例如：古风、探案、群像。' }),
      field('synopsis', '作品简介', { className: 'full', type: 'textarea', value: novel?.synopsis || '', attrs: { maxlength: 2000 }, placeholder: '用一段清晰、有吸引力的文字介绍作品' })
    ),
    h('div', { className: 'form-actions' }, h('a', { className: 'button secondary', href: creating ? '/studio/novels' : `/studio/novels/${novel.id}`, dataset: { link: '' }, text: '取消' }), h('button', { className: 'button', type: 'submit', text: creating ? '创建草稿' : '保存修改' }))
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = formValues(form);
    setFormBusy(form, true, creating ? '创建中…' : '保存中…');
    values.tags = values.tags.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
    try {
      const result = creating ? await api.post('/api/studio/novels', values) : await api.patch(`/api/studio/novels/${novel.id}`, values);
      ctx.toast(creating ? '作品草稿已创建' : '作品信息已保存');
      ctx.navigate(`/studio/novels/${result.novel.id}`, { replace: creating });
    } catch (error) { ctx.toast(error.message, 'error'); setFormBusy(form, false); }
  });
  return form;
}

export function studioNovelNewView(ctx) { return layout(ctx, '/studio/novels/new', novelForm(ctx)); }

function coverPanel(ctx, novel) {
  const form = h('form', { className: 'cover-uploader' },
    cover(novel, 'detail-cover'),
    h('input', { attrs: { type: 'file', name: 'cover', accept: 'image/png,image/jpeg,image/webp,image/gif', required: true } }),
    h('p', { className: 'muted', text: `支持 PNG / JPEG / WebP / GIF，最大 ${Math.floor((ctx.site?.coverMaxFileSize || 2097152) / 1024 / 1024)} MB。` }),
    h('div', { className: 'page-actions' }, h('button', { className: 'button small', type: 'submit', text: '上传封面' }), novel.coverUrl ? h('button', { className: 'button small secondary', type: 'button', text: '删除封面', on: { click: async () => {
      if (!await ctx.confirm('删除封面', '确定删除当前封面吗？')) return;
      try { await api.delete(`/api/studio/novels/${novel.id}/cover`); ctx.toast('封面已删除'); ctx.refresh(); } catch (error) { ctx.toast(error.message, 'error'); }
    } } }) : null)
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    // 先取 FormData 再禁用：文件控件被 disabled 后 FormData 会跳过它，导致空上传。
    const data = new FormData(form);
    setFormBusy(form, true, '上传中…');
    try { await api.upload(`/api/studio/novels/${novel.id}/cover`, data); ctx.toast('封面已更新'); ctx.refresh(); }
    catch (error) { ctx.toast(error.message, 'error'); setFormBusy(form, false); }
  });
  return h('section', { className: 'card panel' }, h('h2', { text: '作品封面' }), form);
}

function chapterTable(ctx, novel, chapters) {
  const total = chapters?.length || 0;
  /** 调整章节顺序：服务端按目标序号整体重排，前端只需给出新序号。 */
  const move = async (chapter, targetIndex) => {
    try {
      await api.post(`/api/studio/chapters/${chapter.id}/reorder`, { indexNo: targetIndex });
      ctx.toast('章节顺序已调整');
      ctx.refresh();
    } catch (error) {
      ctx.toast(error.message, 'error');
    }
  };
  const rows = (chapters || []).map((chapter) => [
    chapter.indexNo,
    h('div', {}, h('strong', { text: chapter.title }), chapter.volumeTitle ? h('small', { className: 'muted', text: chapter.volumeTitle }) : null),
    statusBadge(chapter.reviewStatus), `${formatNumber(chapter.wordCount)} 字`, relativeTime(chapter.updatedAt),
    h('div', { className: 'list-row-actions' },
      h('button', {
        className: 'icon-button', type: 'button', text: '↑',
        disabled: chapter.indexNo <= 1,
        attrs: { title: '上移', 'aria-label': `将“${chapter.title}”上移` },
        on: { click: () => move(chapter, chapter.indexNo - 1) }
      }),
      h('button', {
        className: 'icon-button', type: 'button', text: '↓',
        disabled: chapter.indexNo >= total,
        attrs: { title: '下移', 'aria-label': `将“${chapter.title}”下移` },
        on: { click: () => move(chapter, chapter.indexNo + 1) }
      }),
      h('a', { className: 'button small secondary', href: `/studio/chapters/${chapter.id}`, dataset: { link: '' }, text: '编辑' }),
      h('a', { className: 'text-link', href: `/read/${encodeURIComponent(novel.slug)}/${chapter.indexNo}`, dataset: { link: '' }, text: '预览' }),
      ['draft', 'rejected'].includes(chapter.reviewStatus) ? h('button', { className: 'text-link', type: 'button', text: '送审', on: { click: async () => {
        try { const result = await api.post(`/api/studio/chapters/${chapter.id}/submit`, {}); ctx.toast(result.message || '章节已提交'); ctx.refresh(); } catch (error) { ctx.toast(error.message, 'error'); }
      } } }) : null,
      !['approved', 'removed'].includes(chapter.reviewStatus) ? h('button', { className: 'text-link', type: 'button', text: '删除', on: { click: async () => {
        if (!await ctx.confirm('删除章节', `确定删除“${chapter.title}”吗？`)) return;
        try { await api.delete(`/api/studio/chapters/${chapter.id}`); ctx.toast('章节已删除'); ctx.refresh(); } catch (error) { ctx.toast(error.message, 'error'); }
      } } }) : null
    )
  ]);
  return chapters?.length ? dataTable(['序号', '章节', '状态', '字数', '更新', '操作'], rows) : emptyState('还没有章节', '新建第一章，故事便从这里开始。', h('a', { className: 'button', href: `/studio/novels/${novel.id}/chapters/new`, dataset: { link: '' }, text: '新建章节' }));
}

export async function studioNovelView(ctx, id) {
  const data = await api.get(`/api/studio/novels/${encodeURIComponent(id)}`, { signal: ctx.signal });
  const novel = data.novel;
  const reviewBox = h('section', { className: 'card panel' },
    h('div', { className: 'section-head' }, h('h2', { text: '发布状态' }), statusBadge(novel.reviewStatus)),
    novel.reviewNote ? h('p', { className: 'muted preserve', text: `审核意见：${novel.reviewNote}` }) : null,
    h('div', { className: 'page-actions' },
      ['draft', 'rejected'].includes(novel.reviewStatus) ? h('button', { className: 'button', type: 'button', text: '提交作品审核', on: { click: async () => {
        try { const result = await api.post(`/api/studio/novels/${novel.id}/submit`, {}); ctx.toast(result.message || '作品已提交审核'); ctx.refresh(); } catch (error) { ctx.toast(error.message, 'error'); }
      } } }) : null,
      !['approved', 'removed'].includes(novel.reviewStatus) ? h('button', { className: 'button danger', type: 'button', text: '删除作品', on: { click: async () => {
        if (!await ctx.confirm('删除作品', `将永久删除《${novel.title}》及所有章节，确定继续吗？`)) return;
        try { await api.delete(`/api/studio/novels/${novel.id}`); ctx.toast('作品已删除'); ctx.navigate('/studio/novels', { replace: true }); } catch (error) { ctx.toast(error.message, 'error'); }
      } } }) : null
    )
  );
  const chapterSection = h('section', { className: 'card panel' }, h('div', { className: 'section-head' }, h('h2', { text: `章节管理 · ${data.chapters?.length || 0}` }), h('a', { className: 'button', href: `/studio/novels/${novel.id}/chapters/new`, dataset: { link: '' }, text: '新建章节' })), chapterTable(ctx, novel, data.chapters));
  const trend = h('section', { className: 'card panel' }, h('div', { className: 'section-head' }, h('h2', { text: '近 30 日趋势' }), h('a', { className: 'text-link', href: `/studio/novels/${novel.id}/stats`, dataset: { link: '' }, text: '详细数据 →' })), data.trend?.length ? chart(data.trend, 'views') : emptyState('暂无趋势数据'));
  return layout(ctx, '/studio/novels',
    h('div', { className: 'page-actions' }, h('a', { className: 'text-link', href: '/studio/novels', dataset: { link: '' }, text: '← 返回作品列表' }), h('a', { className: 'text-link', href: `/novel/${encodeURIComponent(novel.slug)}`, dataset: { link: '' }, text: '查看公开页面 →' })),
    h('div', { className: 'editor-layout' }, h('div', {}, novelForm(ctx, novel), reviewBox), h('aside', {}, coverPanel(ctx, novel))),
    chapterSection, trend
  );
}

function chapterEditor(ctx, novel, chapter = null) {
  const creating = !chapter;
  const form = h('form', {},
    h('div', { className: 'editor-layout' },
      h('div', { className: 'card panel' },
        field('volumeTitle', '分卷名', { value: chapter?.volumeTitle || '', attrs: { maxlength: 60 }, placeholder: '可选' }),
        field('title', '章节标题', { value: chapter?.title || '', attrs: { required: true, maxlength: 100 } }),
        field('content', '正文（Markdown）', { type: 'textarea', value: chapter?.content || '', className: 'full', attrs: { required: true, maxlength: ctx.site?.chapterMaxChars || 60000, class: 'editor-textarea' }, hint: '支持 ## 小标题、引用、列表、粗体、斜体、分隔线与安全外链。' })
      ),
      h('aside', { className: 'editor-side' },
        h('section', { className: 'card' }, h('h3', { text: '章节状态' }), chapter ? statusBadge(chapter.reviewStatus) : statusBadge('draft'), chapter?.reviewNote ? h('p', { className: 'muted preserve', text: chapter.reviewNote }) : null),
        h('section', { className: 'card' }, field('authorNote', '作者说', { type: 'textarea', value: chapter?.authorNote || '', attrs: { maxlength: 1000 }, placeholder: '写给读者的话' })),
        h('section', { className: 'card' }, h('p', { className: 'muted', text: creating ? '新章节先保存为草稿，确认内容后再提交审核。' : `当前 ${formatNumber(chapter.wordCount)} 字，保存后自动重新统计。` }), h('button', { className: 'button block', type: 'submit', text: creating ? '保存章节草稿' : '保存章节' }))
      )
    )
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = formValues(form);
    setFormBusy(form, true, '保存中…');
    try {
      const result = creating ? await api.post(`/api/studio/novels/${novel.id}/chapters`, values) : await api.patch(`/api/studio/chapters/${chapter.id}`, values);
      ctx.toast(creating ? '章节草稿已创建' : '章节已保存');
      ctx.navigate(`/studio/chapters/${result.chapter.id}`, { replace: creating });
    } catch (error) { ctx.toast(error.message, 'error'); setFormBusy(form, false); }
  });
  return form;
}

export async function studioChapterNewView(ctx, novelId) {
  const data = await api.get(`/api/studio/novels/${encodeURIComponent(novelId)}`, { signal: ctx.signal });
  return layout(ctx, '/studio/novels', h('div', { className: 'page-actions' }, h('a', { className: 'text-link', href: `/studio/novels/${data.novel.id}`, dataset: { link: '' }, text: `← 返回《${data.novel.title}》` })), chapterEditor(ctx, data.novel));
}

export async function studioChapterView(ctx, id) {
  const data = await api.get(`/api/studio/chapters/${encodeURIComponent(id)}`, { signal: ctx.signal });
  const chapter = data.chapter;
  const actions = h('div', { className: 'page-actions' },
    ['draft', 'rejected'].includes(chapter.reviewStatus) ? h('button', { className: 'button', type: 'button', text: '提交审核', on: { click: async () => {
      try { const result = await api.post(`/api/studio/chapters/${chapter.id}/submit`, {}); ctx.toast(result.message || '章节已提交'); ctx.refresh(); } catch (error) { ctx.toast(error.message, 'error'); }
    } } }) : null,
    h('a', { className: 'button secondary', href: `/read/${encodeURIComponent(data.novel.slug)}/${chapter.indexNo}`, dataset: { link: '' }, text: '阅读预览' }),
    !['approved', 'removed'].includes(chapter.reviewStatus) ? h('button', { className: 'button danger', type: 'button', text: '删除章节', on: { click: async () => {
      if (!await ctx.confirm('删除章节', `确定删除“${chapter.title}”吗？`)) return;
      try { await api.delete(`/api/studio/chapters/${chapter.id}`); ctx.toast('章节已删除'); ctx.navigate(`/studio/novels/${data.novel.id}`, { replace: true }); } catch (error) { ctx.toast(error.message, 'error'); }
    } } }) : null
  );
  return layout(ctx, '/studio/novels', h('div', { className: 'section-head' }, h('a', { className: 'text-link', href: `/studio/novels/${data.novel.id}`, dataset: { link: '' }, text: `← 《${data.novel.title}》` }), actions), chapterEditor(ctx, data.novel, chapter));
}

export async function studioStatsView(ctx, novelId) {
  const days = ctx.url.searchParams.get('days') || 30;
  const data = await api.get(`/api/studio/novels/${encodeURIComponent(novelId)}/stats?days=${encodeURIComponent(days)}`, { signal: ctx.signal });
  const filter = h('form', { className: 'toolbar' }, field('days', '统计周期', { type: 'select', value: days, options: [{ value: '7', label: '近 7 日' }, { value: '30', label: '近 30 日' }, { value: '90', label: '近 90 日' }] }), h('button', { className: 'button', type: 'submit', text: '查看' }));
  filter.addEventListener('submit', (event) => { event.preventDefault(); ctx.navigate(`/studio/novels/${novelId}/stats${queryString(formValues(filter))}`); });
  const ratings = h('div', { className: 'card panel' }, h('h2', { text: `评分分布 · ${Number(data.novel.ratingAvg || 0).toFixed(1)}` }));
  const breakdown = data.ratingBreakdown || {};
  for (let score = 5; score >= 1; score -= 1) ratings.append(h('div', { className: 'detail-metric' }, h('span', { text: `${score} 星` }), h('strong', { text: formatNumber(breakdown[score] ?? breakdown[String(score)] ?? 0) })));
  const comments = h('div', { className: 'card panel' }, h('h2', { text: '近期评论' }));
  for (const item of data.comments || []) comments.append(h('article', { className: 'comment' }, h('div', { className: 'comment-head' }, h('strong', { text: item.author?.displayName || item.author?.username }), h('time', { className: 'muted', text: relativeTime(item.createdAt) })), h('div', { className: 'comment-body', text: item.content })));
  if (!data.comments?.length) comments.append(emptyState('暂无评论'));
  return layout(ctx, '/studio/novels', h('a', { className: 'text-link', href: `/studio/novels/${novelId}`, dataset: { link: '' }, text: `← 返回《${data.novel.title}》` }), filter, novelSummaryCards(data.novel), h('section', { className: 'card panel' }, h('h2', { text: '阅读趋势' }), data.trend?.length ? chart(data.trend, 'views') : emptyState('暂无趋势数据')), h('div', { className: 'rank-grid' }, ratings, comments));
}
