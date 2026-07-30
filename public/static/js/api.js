const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
let memoryCsrfToken = '';

export class ApiError extends Error {
  constructor(message, { status = 0, code = '', data = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

function cookie(name) {
  const prefix = `${encodeURIComponent(name)}=`;
  const found = document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
  if (!found) return '';
  try { return decodeURIComponent(found.slice(prefix.length)); } catch { return found.slice(prefix.length); }
}

function csrfToken() {
  return memoryCsrfToken || cookie('novel_csrf') || sessionStorage.getItem('novel.csrf') || '';
}

export function setCsrfToken(token) {
  memoryCsrfToken = typeof token === 'string' ? token : '';
  if (memoryCsrfToken) sessionStorage.setItem('novel.csrf', memoryCsrfToken);
  else sessionStorage.removeItem('novel.csrf');
}

export async function request(path, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  const headers = new Headers(options.headers || {});
  const init = { ...options, method, headers, credentials: 'same-origin' };
  delete init.bodyJson;

  if (options.bodyJson !== undefined) {
    headers.set('content-type', 'application/json');
    init.body = JSON.stringify(options.bodyJson);
  }
  if (!SAFE_METHODS.has(method) && !headers.has('x-csrf-token')) {
    const token = csrfToken();
    if (token) headers.set('x-csrf-token', token);
  }
  headers.set('accept', 'application/json');

  let response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new ApiError('网络连接失败，请检查网络后重试');
  }

  const contentType = response.headers.get('content-type') || '';
  let data = null;
  if (contentType.includes('application/json')) {
    try { data = await response.json(); } catch { data = null; }
  } else if (response.status !== 204) {
    try { data = { text: await response.text() }; } catch { data = null; }
  }

  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new CustomEvent('auth:expired'));
    throw new ApiError(data?.error || `请求失败（${response.status}）`, {
      status: response.status,
      code: data?.code || '',
      data
    });
  }
  if (data?.csrfToken) setCsrfToken(data.csrfToken);
  return data;
}

export const api = {
  get(path, options) { return request(path, { ...options, method: 'GET' }); },
  post(path, bodyJson, options) { return request(path, { ...options, method: 'POST', bodyJson }); },
  patch(path, bodyJson, options) { return request(path, { ...options, method: 'PATCH', bodyJson }); },
  delete(path, bodyJson, options) { return request(path, { ...options, method: 'DELETE', bodyJson }); },
  async challenge(options) {
    const data = await request('/api/auth/challenge', { ...options, method: 'GET' });
    if (!data?.token) throw new ApiError('无法取得登录安全令牌');
    return data.token;
  },
  async authenticate(mode, values, options = {}) {
    const token = await this.challenge(options);
    return request(`/api/auth/${mode}`, {
      ...options,
      method: 'POST',
      headers: { ...(options.headers || {}), 'x-login-csrf-token': token },
      bodyJson: values
    });
  },
  async upload(path, formData, options = {}) {
    return request(path, { ...options, method: options.method || 'POST', body: formData });
  },
  clearCsrf() { setCsrfToken(''); }
};
