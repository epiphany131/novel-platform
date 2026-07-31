import { api } from '../api.js';
import {
  h, trustedHtml, safeInternalHref, formatNumber, formatDate, relativeTime, labels,
  cover, novelCard, cardGrid, emptyState, pagination, field, formValues, setFormBusy,
  queryString, pageHead, section, statusBadge
} from '../ui.js';

function shell(...children) { return h('div', { className: 'page-shell' }, ...children); }
function selectOptions(items, first) { return [first, ...(items || []).map((item) => ({ value: item.slug ?? item.id, label: item.name }))]; }

function featuredBook(novel) {
  if (!novel) return h('div', { className: 'muted', text: '佳作正在整理中' });
  return h('div', { className: 'feature-book' },
    h('a', { href: `/novel/${encodeURIComponent(novel.slug)}`, dataset: { link: '' } }, cover(novel)),
    h('div', {}, h('span', { className: 'eyebrow', text: '本期精选' }), h('h2', { text: novel.title }),
      h('p', { className: 'muted', text: novel.excerpt || novel.synopsis || '' }),
      h('a', { className: 'text-link', href: `/novel/${encodeURIComponent(novel.slug)}`, dataset: { link: '' }, text: '查看作品 →' }))
  );
}

function rankingPanel(title, items, metric) {
  const list = h('ol', { className: 'rank-list' });
  for (const novel of items || []) {
    const value = metric === 'ratingAvg' ? Number(novel[metric] || 0).toFixed(1) : formatNumber(novel[metric]);
    list.append(h('li', {},
      h('a', { href: `/novel/${encodeURIComponent(novel.slug)}`, dataset: { link: '' }, text: novel.title }),
      h('small', { text: metric === 'ratingAvg' ? `★ ${value}` : value })
    ));
  }
  return h('section', { className: 'card rank-panel' }, h('h3', { text: title }), list);
}

export async function homeView(ctx) {
  const data = await api.get('/api/home', { signal: ctx.signal });
  const featured = data.featured || [];
  const root = shell();
  root.append(h('section', { className: 'hero' },
    h('div', { className: 'hero-copy' },
      h('span', { className: 'eyebrow', text: '中文小说阅读与创作平台' }),
      h('h1', { text: ctx.site?.tagline || '在文字里，抵达未曾见过的远方' }),
      h('p', { text: ctx.site?.description || '发现值得一读的中文故事，也让你的创作被更多人看见。' }),
      h('div', { className: 'hero-actions' },
        h('a', { className: 'button', href: '/library', dataset: { link: '' }, text: '进入书库' }),
        h('a', { className: 'button secondary', href: ctx.user ? '/studio' : '/register', dataset: { link: '' }, text: '开始创作' })
      )
    ),
    h('div', { className: 'hero-feature' }, featuredBook(featured[0]))
  ));
  root.append(h('div', { className: 'stats-strip' },
    h('div', { className: 'stat' }, h('strong', { text: formatNumber(data.stats?.novels) }), h('span', { text: '部公开作品' })),
    h('div', { className: 'stat' }, h('strong', { text: formatNumber(data.stats?.chapters) }), h('span', { text: '个故事章节' })),
    h('div', { className: 'stat' }, h('strong', { text: formatNumber(data.stats?.words) }), h('span', { text: '字创作积累' }))
  ));

  if (ctx.user && data.continueReading?.length) {
    const recent = h('div', { className: 'card-grid' });
    for (const novel of data.continueReading) {
      const card = novelCard(novel);
      card.append(h('a', { className: 'button small', href: `/read/${encodeURIComponent(novel.slug)}/${novel.progress.chapterIndex}`, dataset: { link: '' }, text: `续读 ${novel.progress.chapterTitle || `第 ${novel.progress.chapterIndex} 章`}` }));
      recent.append(card);
    }
    root.append(section('继续阅读', recent, h('a', { className: 'text-link', href: '/shelf', dataset: { link: '' }, text: '查看书架 →' })));
  }
  if (featured.length) root.append(section('编辑精选', cardGrid(featured), h('a', { className: 'text-link', href: '/library?sort=hot', dataset: { link: '' }, text: '浏览更多 →' })));
  if (data.updated?.length) root.append(section('最近更新', cardGrid(data.updated)));
  root.append(section('人气榜单', h('div', { className: 'rank-grid' },
    rankingPanel('热度榜', data.rankings?.hot, 'viewCount'),
    rankingPanel('收藏榜', data.rankings?.favorite, 'favoriteCount'),
    rankingPanel('口碑榜', data.rankings?.rating, 'ratingAvg')
  ), h('a', { className: 'text-link', href: '/rank', dataset: { link: '' }, text: '完整榜单 →' })));
  if (data.categories?.length) {
    const cloud = h('div', { className: 'category-cloud' });
    for (const category of data.categories) cloud.append(h('a', { className: 'category-chip', href: `/library?category=${encodeURIComponent(category.slug)}`, dataset: { link: '' } }, category.name, h('small', { text: `${formatNumber(category.novelCount)} 部` })));
    root.append(section('分类浏览', cloud));
  }
  return root;
}

export async function libraryView(ctx) {
  const params = ctx.url.searchParams;
  const endpoint = `/api/library${queryString({ page: params.get('page') || 1, category: params.get('category') || '', tag: params.get('tag') || '', status: params.get('status') || '', sort: params.get('sort') || 'updated', minWords: params.get('minWords') || '' })}`;
  const data = await api.get(endpoint, { signal: ctx.signal });
  const form = h('form', { className: 'toolbar' },
    field('category', '作品分类', { type: 'select', value: params.get('category') || '', options: selectOptions(ctx.site?.categories, { value: '', label: '全部分类' }) }),
    field('status', '连载状态', { type: 'select', value: params.get('status') || '', options: [{ value: '', label: '全部状态' }, { value: 'serializing', label: '连载中' }, { value: 'completed', label: '已完结' }, { value: 'paused', label: '暂停更新' }] }),
    field('sort', '排序方式', { type: 'select', value: params.get('sort') || 'updated', options: [{ value: 'updated', label: '最近更新' }, { value: 'latest', label: '最新发布' }, { value: 'hot', label: '最多阅读' }, { value: 'favorite', label: '最多收藏' }, { value: 'rating', label: '评分最高' }, { value: 'words', label: '字数最多' }] }),
    field('minWords', '最低字数', { type: 'select', value: params.get('minWords') || '', options: [{ value: '', label: '不限字数' }, { value: '100000', label: '10 万字以上' }, { value: '300000', label: '30 万字以上' }, { value: '1000000', label: '100 万字以上' }] }),
    h('button', { className: 'button', type: 'submit', text: '筛选' })
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    ctx.navigate(`/library${queryString(formValues(form))}`);
  });
  const root = shell(pageHead('作品书库', `共收录 ${formatNumber(data.total)} 部作品`), form);
  root.append(data.items?.length ? cardGrid(data.items) : emptyState('暂无符合条件的作品', '换一组筛选条件再看看。'));
  const pages = pagination(data, (page) => { const next = new URL(ctx.url); next.searchParams.set('page', page); ctx.navigate(next.pathname + next.search); });
  if (pages) root.append(pages);
  return root;
}

function searchNovelResults(data) {
  return data?.items?.length ? cardGrid(data.items) : emptyState('没有找到相关作品', '可尝试缩短关键词或搜索章节正文。');
}

function searchChapterResults(data) {
  if (!data?.items?.length) return emptyState('没有找到相关章节', '可尝试更换关键词。');
  const list = h('div', { className: 'card panel' });
  for (const item of data.items) {
    const snippet = item.snippetHtml || item.snippet;
    list.append(h('article', { className: 'comment' },
      h('h3', {}, h('a', { href: `/read/${encodeURIComponent(item.novel_slug || item.novelSlug || '')}/${item.index_no || item.indexNo}`, dataset: { link: '' }, text: `${item.novel_title || item.novelTitle || '作品'} · ${item.title || '章节'}` })),
      snippet ? trustedHtml('p', snippet, { className: 'muted' }) : null,
      h('small', { className: 'muted', text: `${formatNumber(item.word_count || item.wordCount)} 字` })
    ));
  }
  return list;
}

export async function searchView(ctx) {
  const q = (ctx.url.searchParams.get('q') || '').trim();
  const scope = ctx.url.searchParams.get('scope') || 'all';
  const page = ctx.url.searchParams.get('page') || 1;
  const root = shell(pageHead('全站搜索', q ? `正在搜索“${q}”` : '搜索书名、作者与章节内容'));
  const form = h('form', { className: 'toolbar' },
    field('q', '关键词', { className: 'wide', type: 'search', value: q, attrs: { maxlength: 60, required: true }, placeholder: '输入作品名、作者或正文片段' }),
    field('scope', '搜索范围', { type: 'select', value: scope, options: [{ value: 'all', label: '作品与章节' }, { value: 'novel', label: '仅作品' }, { value: 'chapter', label: '仅章节' }] }),
    h('button', { className: 'button', type: 'submit', text: '搜索' })
  );
  form.addEventListener('submit', (event) => { event.preventDefault(); ctx.navigate(`/search${queryString(formValues(form))}`); });
  root.append(form);
  if (!q) {
    root.append(emptyState('输入一个关键词开始搜索', '支持作品名、简介、作者与章节正文。'));
    return root;
  }
  const data = await api.get(`/api/search${queryString({ q, scope, page })}`, { signal: ctx.signal });
  if (data.novels) root.append(section(`作品 · ${formatNumber(data.novels.total)} 项`, searchNovelResults(data.novels)));
  if (data.chapters) root.append(section(`章节 · ${formatNumber(data.chapters.total)} 项`, searchChapterResults(data.chapters)));
  const pageInfo = scope === 'chapter' ? data.chapters : scope === 'novel' ? data.novels : null;
  const pages = pageInfo ? pagination({ ...pageInfo, page: Number(page) }, (value) => { const next = new URL(ctx.url); next.searchParams.set('page', value); ctx.navigate(next.pathname + next.search); }) : null;
  if (pages) root.append(pages);
  return root;
}

export async function rankView(ctx) {
  const sort = ctx.url.searchParams.get('sort') || 'hot';
  const category = ctx.url.searchParams.get('category') || '';
  const data = await api.get(`/api/rank${queryString({ sort, category, limit: 50 })}`, { signal: ctx.signal });
  const form = h('form', { className: 'toolbar' },
    field('sort', '榜单类型', { type: 'select', value: sort, options: [{ value: 'hot', label: '热度榜' }, { value: 'favorite', label: '收藏榜' }, { value: 'rating', label: '口碑榜' }, { value: 'updated', label: '更新榜' }, { value: 'latest', label: '新书榜' }, { value: 'words', label: '字数榜' }] }),
    field('category', '作品分类', { type: 'select', value: category, options: selectOptions(ctx.site?.categories, { value: '', label: '全部分类' }) }),
    h('button', { className: 'button', type: 'submit', text: '查看榜单' })
  );
  form.addEventListener('submit', (event) => { event.preventDefault(); ctx.navigate(`/rank${queryString(formValues(form))}`); });
  const rows = h('div', { className: 'card panel' });
  (data.items || []).forEach((novel, index) => rows.append(h('div', { className: 'list-row' },
    h('strong', { className: index < 3 ? 'eyebrow' : 'muted', text: String(index + 1).padStart(2, '0') }),
    h('div', { className: 'list-row-main' }, h('a', { href: `/novel/${encodeURIComponent(novel.slug)}`, dataset: { link: '' }, text: novel.title }), h('small', { text: `${novel.author?.displayName || '佚名'} · ${novel.category?.name || labels[novel.serialStatus] || '小说'}` })),
    h('span', { text: sort === 'rating' ? `★ ${Number(novel.ratingAvg || 0).toFixed(1)}` : sort === 'favorite' ? `${formatNumber(novel.favoriteCount)} 收藏` : sort === 'words' ? `${formatNumber(novel.wordCount)} 字` : `${formatNumber(novel.viewCount)} 阅读` })
  )));
  return shell(pageHead(labels[sort] || '作品榜单', '以真实阅读、收藏与评分数据呈现'), form, rows);
}

function chapterDirectory(novel) {
  if (!novel.chapters?.length) return emptyState('还没有可阅读的章节', '作者正在伏案创作中。');
  const list = h('div', { className: 'chapter-list' });
  for (const chapter of novel.chapters) list.append(h('a', { className: 'chapter-link', href: `/read/${encodeURIComponent(novel.slug)}/${chapter.indexNo}`, dataset: { link: '' } },
    h('span', { text: `${chapter.indexNo}. ${chapter.title}` }),
    h('small', { text: `${chapter.volumeTitle ? `${chapter.volumeTitle} · ` : ''}${formatNumber(chapter.wordCount)} 字` })
  ));
  return list;
}

function commentNode(comment, ctx, onReload) {
  const node = h('article', { className: 'comment', id: `comment-${comment.id}` },
    h('div', { className: 'comment-head' },
      h('div', {}, h('a', { className: 'comment-author', href: `/author/${encodeURIComponent(comment.author?.username || '')}`, dataset: { link: '' }, text: comment.author?.displayName || comment.author?.username || '读者' }), ' ', statusBadge(comment.status)),
      h('time', { className: 'muted', dateTime: comment.createdAt || '', text: relativeTime(comment.createdAt) })
    ),
    h('div', { className: 'comment-body', text: comment.content || '' })
  );
  const actions = h('div', { className: 'comment-actions' });
  if (ctx.user) {
    const reply = h('button', { className: 'text-link', type: 'button', text: '回复' });
    reply.addEventListener('click', () => {
      let form = node.querySelector('.reply-form');
      if (form) { form.remove(); return; }
      form = h('form', { className: 'reply-form' }, h('textarea', { name: 'content', maxlength: 1000, required: true, placeholder: `回复 ${comment.author?.displayName || '这位读者'}` }), h('div', { className: 'form-actions' }, h('button', { className: 'button small', type: 'submit', text: '发送回复' })));
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const values = formValues(form);
        setFormBusy(form, true, '发送中…');
        try {
          const result = await api.post('/api/comments', { novelId: ctx.novelId, chapterId: ctx.chapterId || '', parentId: comment.id, content: values.content });
          ctx.toast(result.message || '回复已发送'); await onReload();
        } catch (error) { ctx.toast(error.message, 'error'); setFormBusy(form, false); }
      });
      node.append(form); form.querySelector('textarea').focus();
    });
    actions.append(reply);
    if (comment.author?.id === ctx.user.id || ['moderator', 'admin'].includes(ctx.user.role)) actions.append(h('button', { className: 'text-link', type: 'button', text: '删除', on: { click: async () => {
      if (!await ctx.confirm('删除评论', '删除后无法恢复，确定继续吗？')) return;
      try { await api.delete(`/api/comments/${comment.id}`); ctx.toast('评论已删除'); await onReload(); } catch (error) { ctx.toast(error.message, 'error'); }
    } } }));
    actions.append(h('button', { className: 'text-link', type: 'button', text: '举报', on: { click: () => reportDialog(ctx, 'comment', comment.id) } }));
  }
  node.append(actions);
  if (comment.replies?.length) {
    const replies = h('div', { className: 'comment-replies' });
    for (const child of comment.replies) replies.append(commentNode(child, ctx, onReload));
    node.append(replies);
  }
  return node;
}

async function reportDialog(ctx, targetType, targetId) {
  if (!ctx.user) { ctx.navigate(`/login?next=${encodeURIComponent(location.pathname)}`); return; }
  const form = h('form', {},
    field('reason', '举报原因', { type: 'select', options: [{ value: 'spam', label: '垃圾广告' }, { value: 'abuse', label: '辱骂攻击' }, { value: 'porn', label: '色情低俗' }, { value: 'violence', label: '暴力内容' }, { value: 'plagiarism', label: '涉嫌抄袭' }, { value: 'illegal', label: '违法信息' }, { value: 'other', label: '其他' }] }),
    field('detail', '补充说明', { type: 'textarea', attrs: { maxlength: 500 }, placeholder: '请简要说明问题' }),
    h('button', { className: 'button block', type: 'submit', text: '提交举报' })
  );
  ctx.modal('举报内容', form, { actions: false });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = formValues(form);
    setFormBusy(form, true, '提交中…');
    try { const result = await api.post('/api/reports', { targetType, targetId, ...values }); ctx.closeModal(); ctx.toast(result.message || '举报已提交'); }
    catch (error) { ctx.toast(error.message, 'error'); setFormBusy(form, false); }
  });
}

export function commentsSection(ctx, novelId, chapterId = '') {
  const root = h('div');
  const load = async (page = 1) => {
    root.replaceChildren(h('div', { className: 'skeleton card-skeleton' }));
    try {
      const data = await api.get(`/api/comments${queryString({ novelId, chapterId, page })}`);
      const content = h('div');
      if (ctx.user) {
        const form = h('form', { className: 'card comment-form' }, field('content', '发表评论', { type: 'textarea', attrs: { maxlength: 1000, required: true }, placeholder: '友善交流，认真表达你的阅读感受' }), h('div', { className: 'form-actions' }, h('button', { className: 'button', type: 'submit', text: '发布评论' })));
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const values = formValues(form);
          setFormBusy(form, true, '发布中…');
          try { const result = await api.post('/api/comments', { novelId, chapterId, content: values.content }); ctx.toast(result.message || '评论已发布'); await load(1); }
          catch (error) { ctx.toast(error.message, 'error'); setFormBusy(form, false); }
        });
        content.append(form);
      } else content.append(h('div', { className: 'card comment-form center' }, h('p', { text: '登录后参与讨论，与作者和读者交流。' }), h('a', { className: 'button small', href: `/login?next=${encodeURIComponent(location.pathname)}`, dataset: { link: '' }, text: '登录评论' })));
      const list = h('div', { className: 'card panel' });
      const commentCtx = { ...ctx, novelId, chapterId };
      if (data.items?.length) for (const comment of data.items) list.append(commentNode(comment, commentCtx, () => load(page)));
      else list.append(emptyState('还没有评论', '来写下第一条阅读感受吧。'));
      content.append(list);
      const pages = pagination(data, load); if (pages) content.append(pages);
      root.replaceChildren(content);
    } catch (error) { root.replaceChildren(emptyState('评论暂时无法加载', error.message)); }
  };
  load();
  return root;
}

/**
 * 五星评分控件。
 * 已评分时额外给一个「清除评分」入口，否则读者只能改分、无法撤销。
 */
function ratingInput(ctx, novel) {
  const current = Number(novel.viewer?.rating || 0);
  const requireLogin = () => {
    ctx.navigate(`/login?next=${encodeURIComponent(location.pathname)}`);
  };
  const stars = h('div', { className: 'rating-input', attrs: { 'aria-label': '作品评分' } },
    ...[1, 2, 3, 4, 5].map((score) => h('button', {
      type: 'button',
      className: current === score ? 'active' : '',
      title: `${score} 星`,
      text: '★',
      attrs: { 'aria-pressed': String(current === score) },
      on: {
        click: async () => {
          if (!ctx.user) return requireLogin();
          try {
            await api.post('/api/ratings', { novelId: novel.id, score });
            ctx.toast('评分已提交');
            ctx.refresh();
          } catch (error) {
            ctx.toast(error.message, 'error');
          }
        }
      }
    }))
  );
  if (!current) return stars;
  return h('div', {}, stars,
    h('button', {
      className: 'text-link', type: 'button', text: '清除我的评分',
      on: {
        click: async () => {
          try {
            await api.delete(`/api/ratings/${novel.id}`);
            ctx.toast('评分已清除');
            ctx.refresh();
          } catch (error) {
            ctx.toast(error.message, 'error');
          }
        }
      }
    })
  );
}

export async function novelView(ctx, slug) {
  const data = await api.get(`/api/novels/${encodeURIComponent(slug)}`, { signal: ctx.signal });
  const novel = data.novel;
  const firstChapter = novel.viewer?.progress?.chapterIndex || novel.chapters?.[0]?.indexNo;
  const main = h('div', { className: 'detail-main' },
    h('div', { className: 'tags' }, novel.category ? h('a', { className: 'tag', href: `/library?category=${encodeURIComponent(novel.category.slug)}`, dataset: { link: '' }, text: novel.category.name }) : null, statusBadge(novel.reviewStatus), h('span', { className: 'tag gray', text: labels[novel.serialStatus] || novel.serialStatus })),
    h('h1', { text: novel.title }),
    h('p', { className: 'muted' }, '作者 ', h('a', { href: `/author/${encodeURIComponent(novel.author?.username || '')}`, dataset: { link: '' }, text: novel.author?.displayName || novel.author?.username || '佚名' }), ` · ${formatDate(novel.updatedAt)} 更新`),
    h('div', { className: 'tags' }, ...(novel.tags || []).map((tag) => h('a', { className: 'tag', href: `/library?tag=${encodeURIComponent(tag)}`, dataset: { link: '' }, text: tag }))),
    h('p', { className: 'synopsis', text: novel.synopsis || '作者暂未填写作品简介。' }),
    h('div', { className: 'page-actions' },
      firstChapter ? h('a', { className: 'button', href: `/read/${encodeURIComponent(novel.slug)}/${firstChapter}`, dataset: { link: '' }, text: novel.viewer?.progress ? '继续阅读' : '开始阅读' }) : null,
      h('button', { className: `button ${novel.viewer?.favorited ? 'secondary' : 'jade'}`, type: 'button', id: 'favorite-button', text: novel.viewer?.favorited ? '已在书架' : '加入书架' }),
      novel.viewer?.canEdit ? h('a', { className: 'button secondary', href: `/studio/novels/${novel.id}`, dataset: { link: '' }, text: '编辑作品' }) : null,
      ctx.user ? h('button', { className: 'button secondary', type: 'button', text: '举报', on: { click: () => reportDialog(ctx, 'novel', novel.id) } }) : null
    )
  );
  const side = h('aside', { className: 'detail-side' },
    h('div', { className: 'detail-metric' }, h('span', { text: '总字数' }), h('strong', { text: formatNumber(novel.wordCount) })),
    h('div', { className: 'detail-metric' }, h('span', { text: '章节' }), h('strong', { text: formatNumber(novel.chapterCount) })),
    h('div', { className: 'detail-metric' }, h('span', { text: '阅读' }), h('strong', { text: formatNumber(novel.viewCount) })),
    h('div', { className: 'detail-metric' }, h('span', { text: '收藏' }), h('strong', { id: 'favorite-count', text: formatNumber(novel.favoriteCount) })),
    h('div', {}, h('span', { className: 'muted', text: '读者评分' }), h('h2', { id: 'rating-summary', text: `${Number(novel.ratingAvg || 0).toFixed(1)} / 5` }), h('small', { className: 'muted', text: `${formatNumber(novel.ratingCount)} 人评分` })),
    data.settings?.allowRatings ? ratingInput(ctx, novel) : null
  );
  const hero = h('section', { className: 'card detail-hero' }, h('div', { className: 'detail-cover' }, cover(novel, 'novel-cover')), main, side);
  const root = shell(hero, section(`目录 · ${novel.chapterCount} 章`, chapterDirectory(novel)));
  // id 必须是 comments：通知与举报里的链接都是 /novel/:slug#comments。
  if (data.settings?.allowComments) root.append(section('读者评论', commentsSection(ctx, novel.id), null, 'comments'));
  if (data.related?.length) root.append(section('同类作品', cardGrid(data.related)));

  hero.querySelector('#favorite-button')?.addEventListener('click', async (event) => {
    if (!ctx.user) { ctx.navigate(`/login?next=${encodeURIComponent(location.pathname)}`); return; }
    event.currentTarget.disabled = true;
    try {
      const result = novel.viewer?.favorited ? await api.delete(`/api/shelf/${novel.id}`) : await api.post(`/api/shelf/${novel.id}`, {});
      novel.viewer = { ...(novel.viewer || {}), favorited: result.favorited };
      event.currentTarget.textContent = result.favorited ? '已在书架' : '加入书架';
      event.currentTarget.className = `button ${result.favorited ? 'secondary' : 'jade'}`;
      hero.querySelector('#favorite-count').textContent = formatNumber(result.favoriteCount);
      ctx.toast(result.favorited ? '已加入书架' : '已移出书架');
    } catch (error) { ctx.toast(error.message, 'error'); } finally { event.currentTarget.disabled = false; }
  });
  return root;
}

export async function authorView(ctx, username) {
  const data = await api.get(`/api/authors/${encodeURIComponent(username)}${queryString({ page: ctx.url.searchParams.get('page') || 1 })}`, { signal: ctx.signal });
  const author = data.author;
  const initial = (author.displayName || author.username || '作').slice(0, 1);
  const hero = h('section', { className: 'card profile-hero' },
    h('div', { className: 'avatar', text: initial }),
    h('div', {}, h('span', { className: 'eyebrow', text: labels[author.role] || '作者' }), h('h1', { text: author.displayName || author.username }), h('p', { className: 'muted preserve', text: author.bio || '这位作者还没有写个人简介。' }), h('small', { className: 'muted', text: `${formatDate(author.createdAt)} 加入` })),
    h('div', { className: 'profile-stats' },
      h('div', {}, h('strong', { text: formatNumber(data.stats?.novels) }), h('span', { text: '作品' })),
      h('div', {}, h('strong', { text: formatNumber(data.stats?.words) }), h('span', { text: '字数' })),
      h('div', {}, h('strong', { text: formatNumber(data.stats?.views) }), h('span', { text: '阅读' })),
      h('div', {}, h('strong', { text: formatNumber(data.stats?.favorites) }), h('span', { text: '收藏' }))
    )
  );
  const root = shell(hero, section('作者作品', data.novels?.items?.length ? cardGrid(data.novels.items) : emptyState('暂无公开作品')));
  const pages = pagination(data.novels, (page) => { const next = new URL(ctx.url); next.searchParams.set('page', page); ctx.navigate(next.pathname + next.search); });
  if (pages) root.append(pages);
  return root;
}

export function aboutView(ctx) {
  return shell(pageHead('关于本站', ctx.site?.tagline || '在这里写下你的故事'),
    h('article', { className: 'card panel preserve' },
      h('h2', { text: ctx.site?.siteName || '墨阅书斋' }),
      h('p', { text: ctx.site?.description || '一个自托管的小说发布与阅读平台。' }),
      h('h3', { text: '阅读与创作' }),
      h('p', { text: '我们希望为中文小说读者提供清爽、稳定、尊重文字的阅读体验，也为创作者提供从草稿、章节管理到发布审核和数据趋势的一站式工具。' }),
      h('h3', { text: '安装到手机' }),
      h('p', { text: '本站是可安装的 Web 应用：Android 上用浏览器菜单的「安装应用 / 添加到主屏幕」，iPhone 上用 Safari 的分享菜单选择「添加到主屏幕」。安装后全屏启动，读过的章节在断网时也能继续看。' }),
      ctx.site?.contactEmail ? h('p', {}, '联系我们：', h('a', { href: `mailto:${ctx.site.contactEmail}`, text: ctx.site.contactEmail })) : null
    ));
}

/**
 * 离线兜底页。Service Worker 在完全无缓存可用时会导航到这里，
 * 因此这个视图不能发起任何网络请求。
 */
export function offlineView(ctx) {
  return shell(
    h('section', { className: 'card error-state' },
      h('span', { className: 'eyebrow', text: '离线' }),
      h('h1', { text: '暂时连不上网络' }),
      h('p', { className: 'muted', text: '恢复网络后即可继续浏览。已缓存过的章节仍然可以在书架里打开。' }),
      h('div', { className: 'page-actions' },
        h('button', { className: 'button', type: 'button', text: '重试', on: { click: () => ctx.refresh() } }),
        h('a', { className: 'button secondary', href: '/shelf', dataset: { link: '' }, text: '我的书架' })
      )
    )
  );
}
