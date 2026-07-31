import { api } from '../api.js';
import {
  h, formatNumber, relativeTime, safeInternalHref, novelCard, emptyState, pagination,
  field, formValues, setFormBusy, queryString, pageHead, consoleNav, labels
} from '../ui.js';

function shell(...children) { return h('div', { className: 'page-shell' }, ...children); }

function authPage(ctx, mode) {
  const login = mode === 'login';
  const next = ctx.url.searchParams.get('next') || (login ? '/' : '/');
  const form = h('form', { id: 'auth-form', attrs: { novalidate: '' } },
    field('username', '用户名', { attrs: { required: true, minlength: 3, maxlength: 30, autocomplete: 'username', autocapitalize: 'none' }, placeholder: '3—30 个字符' }),
    login ? null : field('email', '电子邮箱', { type: 'email', attrs: { maxlength: 120, autocomplete: 'email' }, placeholder: '用于账号联系' }),
    login ? null : field('displayName', '昵称', { attrs: { maxlength: 30, autocomplete: 'nickname' }, placeholder: '留空则与用户名相同' }),
    field('password', '密码', { type: 'password', attrs: { required: true, minlength: login ? 1 : 10, maxlength: 128, autocomplete: login ? 'current-password' : 'new-password' }, hint: login ? '' : '至少 10 位，建议混合大小写字母、数字与符号。' }),
    login ? null : field('confirmPassword', '确认密码', { type: 'password', attrs: { required: true, minlength: 10, maxlength: 128, autocomplete: 'new-password' } }),
    h('button', { className: 'button block', type: 'submit', text: login ? '登录' : '创建账号' })
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = formValues(form);
    if (!login && values.password !== values.confirmPassword) { ctx.toast('两次输入的密码不一致', 'error'); form.elements.confirmPassword.focus(); return; }
    delete values.confirmPassword;
    setFormBusy(form, true, login ? '正在登录…' : '正在注册…');
    try {
      const result = await api.authenticate(mode, values);
      ctx.setUser(result.user);
      ctx.toast(login ? '欢迎回来' : '账号创建成功');
      ctx.navigate(next.startsWith('/') && !next.startsWith('//') ? next : '/', { replace: true });
    } catch (error) {
      ctx.toast(error.message, 'error');
      setFormBusy(form, false);
    }
  });
  return h('div', { className: 'page-shell' }, h('section', { className: 'card auth-page' },
    h('aside', { className: 'auth-aside' }, h('span', { className: 'eyebrow', text: '墨阅书斋' }), h('h1', { text: login ? '重逢于字里行间' : '从这里，写下新的一页' }), h('p', { text: login ? '登录后同步书架、评分、评论和阅读进度。' : '创建账号，收藏喜欢的故事，或成为故事的讲述者。' })),
    h('div', { className: 'auth-panel' },
      h('h2', { text: login ? '登录账号' : '注册账号' }),
      h('p', { text: login ? '继续你的阅读与创作。' : '欢迎加入中文创作社区。' }),
      form,
      h('div', { className: 'auth-links' },
        h('a', { className: 'text-link', href: login ? '/register' : '/login', dataset: { link: '' }, text: login ? '还没有账号？注册' : '已有账号？登录' }),
        h('a', { className: 'text-link', href: '/', dataset: { link: '' }, text: '返回首页' })
      )
    )
  ));
}

export function loginView(ctx) { return authPage(ctx, 'login'); }
export function registerView(ctx) {
  if (ctx.site && ctx.site.allowRegistration === false) return shell(h('section', { className: 'card error-state' }, h('h1', { text: '注册暂未开放' }), h('p', { className: 'muted', text: '站点管理员暂时关闭了新用户注册。' }), h('a', { className: 'button', href: '/', dataset: { link: '' }, text: '返回首页' })));
  return authPage(ctx, 'register');
}

export async function shelfView(ctx) {
  const page = ctx.url.searchParams.get('page') || 1;
  const sort = ctx.url.searchParams.get('sort') || 'recent';
  const data = await api.get(`/api/shelf${queryString({ page, sort })}`, { signal: ctx.signal });
  const form = h('form', { className: 'toolbar' },
    field('sort', '书架排序', { type: 'select', value: sort, options: [{ value: 'recent', label: '最近收藏' }, { value: 'update', label: '最近更新' }, { value: 'title', label: '作品名称' }] }),
    h('button', { className: 'button', type: 'submit', text: '排序' })
  );
  form.addEventListener('submit', (event) => { event.preventDefault(); ctx.navigate(`/shelf${queryString(formValues(form))}`); });
  const root = shell(pageHead('我的书架', `共收藏 ${formatNumber(data.total)} 部作品`, [h('a', { className: 'button secondary', href: '/library', dataset: { link: '' }, text: '发现新书' })]), form);
  if (data.recentlyRead?.length) {
    const recent = h('section', { className: 'section' }, h('div', { className: 'section-head' }, h('h2', { text: '最近阅读' })));
    const rows = h('div', { className: 'card panel' });
    for (const item of data.recentlyRead) rows.append(h('div', { className: 'list-row' },
      h('div', { className: 'list-row-main' }, h('a', { href: `/read/${encodeURIComponent(item.slug)}/${item.chapterIndex}`, dataset: { link: '' }, text: item.title }), h('small', { text: `读至 ${item.chapterTitle || `第 ${item.chapterIndex} 章`} · ${item.percent || 0}% · ${relativeTime(item.updatedAt)}` })),
      h('a', { className: 'button small', href: `/read/${encodeURIComponent(item.slug)}/${item.chapterIndex}`, dataset: { link: '' }, text: '继续阅读' })
    ));
    recent.append(rows); root.append(recent);
  }
  const grid = h('div', { className: 'card-grid' });
  for (const item of data.items || []) {
    const card = novelCard(item);
    const controls = h('div', { className: 'page-actions' });
    if (item.progress) controls.append(h('a', { className: 'button small', href: `/read/${encodeURIComponent(item.slug)}/${item.progress.chapterIndex}`, dataset: { link: '' }, text: '续读' }));
    controls.append(h('button', { className: 'button small secondary', type: 'button', text: '移出', on: { click: async () => {
      if (!await ctx.confirm('移出书架', `确定将《${item.title}》移出书架吗？`)) return;
      try { await api.delete(`/api/shelf/${item.id}`); ctx.toast('已移出书架'); ctx.refresh(); } catch (error) { ctx.toast(error.message, 'error'); }
    } } }));
    if (item.progress) controls.append(h('button', { className: 'text-link', type: 'button', text: '清除进度', on: { click: async () => {
      try { await api.delete(`/api/progress/${item.id}`); ctx.toast('阅读进度已清除'); ctx.refresh(); } catch (error) { ctx.toast(error.message, 'error'); }
    } } }));
    card.append(controls);
    grid.append(card);
  }
  root.append(h('section', { className: 'section' }, h('div', { className: 'section-head' }, h('h2', { text: '收藏作品' })), data.items?.length ? grid : emptyState('书架还是空的', '去书库找一本感兴趣的作品吧。', h('a', { className: 'button', href: '/library', dataset: { link: '' }, text: '逛逛书库' }))));
  const pages = pagination(data, (value) => { const next = new URL(ctx.url); next.searchParams.set('page', value); ctx.navigate(next.pathname + next.search); });
  if (pages) root.append(pages);
  return root;
}

export async function notificationsView(ctx) {
  const page = ctx.url.searchParams.get('page') || 1;
  const unread = ctx.url.searchParams.get('unread') || '';
  const data = await api.get(`/api/notifications${queryString({ page, unread })}`, { signal: ctx.signal });
  const actions = [];
  if (data.unreadCount) actions.push(h('button', { className: 'button', type: 'button', text: '全部标为已读', on: { click: async () => {
    try { await api.post('/api/notifications/read-all', {}); ctx.toast('全部消息已标为已读'); ctx.updateUnread(0); ctx.refresh(); } catch (error) { ctx.toast(error.message, 'error'); }
  } } }));
  const root = shell(pageHead('消息通知', `${formatNumber(data.unreadCount)} 条未读消息`, actions));
  const tabs = h('nav', { className: 'tabs' },
    h('a', { href: '/notifications', dataset: { link: '' }, className: unread ? '' : 'active', text: '全部消息' }),
    h('a', { href: '/notifications?unread=1', dataset: { link: '' }, className: unread ? 'active' : '', text: '仅看未读' })
  );
  root.append(tabs);
  const list = h('div', { className: 'card panel' });
  for (const item of data.items || []) {
    const open = async () => {
      if (!item.read) {
        try { const result = await api.post(`/api/notifications/${item.id}/read`, {}); ctx.updateUnread(result.unreadCount); } catch { /* 导航优先 */ }
      }
      if (item.link) ctx.navigate(safeInternalHref(item.link, '/notifications'));
      else ctx.refresh();
    };
    list.append(h('article', { className: `list-row ${item.read ? '' : 'unread'}` },
      h('button', { className: 'list-row-main text-link', type: 'button', on: { click: open } }, h('strong', { text: item.title }), h('small', { text: `${item.body || '无详细内容'} · ${relativeTime(item.createdAt)}` })),
      h('div', { className: 'list-row-actions' },
        !item.read ? h('button', { className: 'button small secondary', type: 'button', text: '标为已读', on: { click: async () => { try { const result = await api.post(`/api/notifications/${item.id}/read`, {}); ctx.updateUnread(result.unreadCount); ctx.refresh(); } catch (error) { ctx.toast(error.message, 'error'); } } } }) : null,
        h('button', { className: 'text-link', type: 'button', text: '删除', on: { click: async () => { try { const result = await api.delete(`/api/notifications/${item.id}`); ctx.updateUnread(result.unreadCount); ctx.toast('消息已删除'); ctx.refresh(); } catch (error) { ctx.toast(error.message, 'error'); } } } })
      )
    ));
  }
  root.append(data.items?.length ? list : emptyState(unread ? '没有未读消息' : '暂时没有消息', '新评论、收藏与审核结果会出现在这里。'));
  const pages = pagination(data, (value) => { const next = new URL(ctx.url); next.searchParams.set('page', value); ctx.navigate(next.pathname + next.search); });
  if (pages) root.append(pages);
  return root;
}

export async function meView(ctx) {
  const data = await api.get('/api/auth/me', { signal: ctx.signal });
  const user = data.user;
  ctx.setUser(user);
  const profileForm = h('form', { attrs: { novalidate: '' } },
    h('div', { className: 'form-grid' },
      field('username', '用户名', { value: user.username, attrs: { required: true, minlength: 2, maxlength: 30 }, hint: '登录用的名字，全站唯一；修改后昵称会自动同步。' }),
      field('displayName', '昵称', { value: user.displayName, attrs: { maxlength: 30 }, hint: '公开显示的名字，修改用户名后会自动跟随。' }),
      field('email', '电子邮箱', { type: 'email', value: user.email, attrs: { maxlength: 120 } }),
      field('bio', '个人简介', { className: 'full', type: 'textarea', value: user.bio, attrs: { maxlength: 500 }, placeholder: '介绍一下你自己' })
    ),
    h('div', { className: 'form-actions' }, h('button', { className: 'button', type: 'submit', text: '保存资料' }))
  );
  // 用户名与昵称同步：改用户名时，昵称输入框自动跟随（服务端同样强制同步）。
  const usernameInput = profileForm.elements.username;
  const displayNameInput = profileForm.elements.displayName;
  usernameInput.addEventListener('input', () => { displayNameInput.value = usernameInput.value; });
  profileForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    // 先读值再禁用：FormData 会跳过 disabled 控件，顺序反了会提交空对象。
    const values = formValues(profileForm);
    setFormBusy(profileForm, true, '保存中…');
    try { const result = await api.patch('/api/auth/profile', values); ctx.setUser(result.user); ctx.toast('个人资料已保存'); }
    catch (error) { ctx.toast(error.message, 'error'); } finally { setFormBusy(profileForm, false); }
  });
  const passwordForm = h('form', { attrs: { novalidate: '' } },
    field('currentPassword', '当前密码', { type: 'password', attrs: { required: true, autocomplete: 'current-password' } }),
    field('newPassword', '新密码', { type: 'password', attrs: { required: true, minlength: 10, maxlength: 128, autocomplete: 'new-password' }, hint: '至少 10 位，且不能与当前密码相同。' }),
    h('div', { className: 'form-actions' }, h('button', { className: 'button', type: 'submit', text: '修改密码' }))
  );
  passwordForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    // 先读值再禁用：FormData 会跳过 disabled 控件，顺序反了会提交空对象。
    const values = formValues(passwordForm);
    setFormBusy(passwordForm, true, '修改中…');
    try { const result = await api.post('/api/auth/change-password', values); ctx.setUser(result.user); passwordForm.reset(); ctx.toast('密码已修改，其他会话已退出'); }
    catch (error) { ctx.toast(error.message, 'error'); } finally { setFormBusy(passwordForm, false); }
  });
  const security = h('div', {}, passwordForm, h('hr'), h('div', { className: 'list-row' },
    h('div', { className: 'list-row-main' }, h('strong', { text: '退出其他设备' }), h('small', { text: '保留当前会话，并让其他设备上的登录失效。' })),
    h('button', { className: 'button secondary', type: 'button', text: '退出其他设备', on: { click: async () => {
      if (!await ctx.confirm('退出其他设备', '确定要结束其他所有登录会话吗？')) return;
      try { const result = await api.post('/api/auth/logout-others', {}); ctx.toast(`已退出 ${result.removed || 0} 个其他会话`); } catch (error) { ctx.toast(error.message, 'error'); }
    } } })
  ));
  const content = h('div', {},
    h('section', { className: 'card panel' }, h('h2', { text: '个人资料' }), h('p', { className: 'muted', text: `身份：${labels[user.role] || user.role} · 用户名与昵称同步更新` }), profileForm),
    h('section', { className: 'card panel' }, h('h2', { text: '账号安全' }), security)
  );
  return shell(pageHead('个人设置', '管理公开资料与账号安全'), h('div', { className: 'account-layout' }, consoleNav('account', '/me', user.role), content));
}
