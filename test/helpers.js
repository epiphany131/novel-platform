'use strict';

const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const path = require('node:path');
const assert = require('node:assert/strict');

const Database = require('../db');
const { createApp } = require('../app');
const { slugify, countWords } = require('../lib/validate');

const ROOT_DIR = path.resolve(__dirname, '..');
const ADMIN_USERNAME = 'admin';
const ADMIN_PASSWORD = 'Admin-Test#7wK9!Production';
const TEST_ENV = Object.freeze({
  ADMIN_USERNAME,
  ADMIN_PASSWORD,
  DB_PATH: ':memory:',
  COOKIE_SECURE: 'false',
  TRUST_PROXY: '0'
});

function randomString(bytes = 8) {
  return randomBytes(bytes).toString('hex');
}

function randomUsername(prefix = 'user') {
  return `${prefix}_${randomString(6)}`.slice(0, 30);
}

function randomPassword() {
  return `T!${randomBytes(18).toString('base64url')}9a`;
}

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  setCookie(line) {
    if (typeof line !== 'string' || line.length === 0) return;
    const first = line.split(';', 1)[0];
    const separator = first.indexOf('=');
    if (separator < 1) return;
    const name = first.slice(0, separator).trim();
    const rawValue = first.slice(separator + 1).trim();
    const deleted = /(?:^|;)\s*Max-Age=0(?:;|$)/i.test(line) ||
      /(?:^|;)\s*Expires=Thu, 01 Jan 1970 00:00:00 GMT(?:;|$)/i.test(line);
    if (deleted) {
      this.cookies.delete(name);
      return;
    }
    try {
      this.cookies.set(name, decodeURIComponent(rawValue));
    } catch {
      this.cookies.set(name, rawValue);
    }
  }

  absorb(response) {
    const lines = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
    for (const line of lines) this.setCookie(line);
    return lines;
  }

  get(name) {
    return this.cookies.get(name);
  }

  has(name) {
    return this.cookies.has(name);
  }

  header() {
    return [...this.cookies.entries()]
      .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
      .join('; ');
  }

  clone() {
    const copy = new CookieJar();
    copy.cookies = new Map(this.cookies);
    return copy;
  }
}

async function startHttpServer(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    server,
    baseUrl,
    async close() {
      server.closeIdleConnections?.();
      if (!server.listening) return;
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  };
}

class TestClient {
  constructor(baseUrl, jar = new CookieJar()) {
    this.baseUrl = baseUrl;
    this.jar = jar;
    this.csrfToken = '';
    this.loginCsrfToken = '';
  }

  async request(urlPath, options = {}) {
    const method = options.method || (options.body === undefined ? 'GET' : 'POST');
    const headers = new Headers(options.headers || {});
    const cookie = this.jar.header();
    if (cookie && !headers.has('cookie')) headers.set('cookie', cookie);
    if (options.csrf) {
      const token = options.csrfToken || this.csrfToken;
      if (token) headers.set('x-csrf-token', token);
    }
    if (options.loginCsrf) {
      const token = options.loginCsrfToken || this.loginCsrfToken;
      if (token) headers.set('x-login-csrf-token', token);
    }

    let body = options.body;
    if (body !== undefined && body !== null &&
        !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body) &&
        typeof body !== 'string' && typeof body?.pipe !== 'function') {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(body);
    }

    const response = await fetch(new URL(urlPath, this.baseUrl), {
      method,
      headers,
      body,
      redirect: 'manual'
    });
    const setCookies = this.jar.absorb(response);
    const text = await response.text();
    let json = null;
    if (text) {
      try { json = JSON.parse(text); } catch { json = null; }
    }
    return { status: response.status, headers: response.headers, setCookies, text, json };
  }

  async challenge() {
    const response = await this.request('/api/auth/challenge');
    assert.equal(response.status, 200, response.text);
    assert.equal(typeof response.json?.token, 'string');
    this.loginCsrfToken = response.json.token;
    return response;
  }

  async register({ username = randomUsername(), password = randomPassword(), ...profile } = {}) {
    await this.challenge();
    const response = await this.request('/api/auth/register', {
      method: 'POST',
      loginCsrf: true,
      body: { username, password, ...profile }
    });
    if (response.json?.csrfToken) this.csrfToken = response.json.csrfToken;
    return { response, username, password, user: response.json?.user };
  }

  async login(username, password) {
    await this.challenge();
    const response = await this.request('/api/auth/login', {
      method: 'POST',
      loginCsrf: true,
      body: { username, password }
    });
    if (response.json?.csrfToken) this.csrfToken = response.json.csrfToken;
    return response;
  }
}

async function createMemoryDatabase(overrides = {}) {
  const env = { ...TEST_ENV, ...overrides };
  const db = new Database({ dbPath: ':memory:', env });
  await db.init();
  return db;
}

async function createTestContext(t, envOverrides = {}, options = {}) {
  const env = { ...TEST_ENV, ...envOverrides };
  const db = await createMemoryDatabase(env);
  // rootDir 决定 public/ 与 data/covers/ 的位置；封面上传测试会传入临时目录，
  // 避免把测试产物写进仓库。
  const rootDir = options.rootDir || ROOT_DIR;
  const app = createApp({ db, rootDir, env });
  const http = await startHttpServer(app);
  const client = new TestClient(http.baseUrl);

  if (t?.after) {
    t.after(async () => {
      await http.close();
      db.close();
    });
  }

  return {
    env,
    db,
    app,
    rootDir,
    coversDir: path.join(rootDir, 'data', 'covers'),
    server: http.server,
    baseUrl: http.baseUrl,
    client,
    newClient: () => new TestClient(http.baseUrl),
    async close() {
      await http.close();
      db.close();
    }
  };
}

async function createUser(db, options = {}) {
  const username = options.username || randomUsername(options.prefix || 'user');
  const password = options.password || randomPassword();
  const user = await db.users.create({
    username,
    password,
    role: options.role || 'reader',
    displayName: options.displayName || username,
    email: options.email || ''
  });
  return { user, username, password };
}

async function loginAs(client, credentials) {
  const response = await client.login(credentials.username, credentials.password);
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json?.user?.username, credentials.username);
  return response.json.user;
}

async function loginAsAdmin(client) {
  return loginAs(client, { username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
}

function createPublishedNovel(db, authorId, options = {}) {
  const title = options.title || `测试小说${randomString(4)}`;
  const novel = db.novels.create({
    title,
    slug: options.slug || slugify(title, `novel-${randomString(3)}`),
    authorId,
    penName: options.penName || '',
    synopsis: options.synopsis || '这是用于生产质量测试的公开作品简介。',
    categoryId: options.categoryId || null,
    reviewStatus: options.reviewStatus || 'approved'
  });
  const tags = options.tags || [];
  if (tags.length > 0) db.tags.setForNovel(novel.id, tags);
  const current = db.novels.findById(novel.id);
  db.novels.reindex(current, tags);
  return db.novels.findById(novel.id);
}

function createPublishedChapter(db, novelId, options = {}) {
  const content = options.content || '山河依旧，故事由此开始。'.repeat(12);
  const chapter = db.chapters.create({
    novelId,
    title: options.title || '第一章 起点',
    content,
    volumeTitle: options.volumeTitle || '',
    authorNote: options.authorNote || '',
    wordCount: options.wordCount ?? countWords(content),
    reviewStatus: options.reviewStatus || 'approved',
    indexNo: options.indexNo
  });
  db.novels.recountChapters(novelId);
  return chapter;
}

function assertStatus(response, expected) {
  assert.equal(response.status, expected, response.text || `expected HTTP ${expected}, got ${response.status}`);
  return response;
}

/**
 * 造一张真实的最小 PNG（尺寸可控）。
 * 手写 IHDR/IDAT/IEND，避免为测试引入图像库。
 * noise=true 时填充随机像素，使压缩后体积接近原始大小，便于测试体积上限。
 */
function pngFixture(width = 120, height = 160, { noise = false } = {}) {
  const zlib = require('node:zlib');
  const crc = (buffer) => {
    let value = 0xffffffff;
    for (const byte of buffer) {
      value ^= byte;
      for (let bit = 0; bit < 8; bit += 1) {
        value = (value >>> 1) ^ (0xedb88320 & -(value & 1));
      }
    }
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, checksum]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 2;   // color type: truecolor
  // 每行 1 字节过滤器 + width*3 字节像素。
  const stride = 1 + width * 3;
  const raw = noise ? randomBytes(height * stride) : Buffer.alloc(height * stride, 0x80);
  for (let row = 0; row < height; row += 1) raw[row * stride] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/** 构造 multipart/form-data 请求体。 */
function multipart(files = [], fields = {}) {
  const boundary = `----NovelTest${randomString(8)}`;
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
    ));
  }
  for (const file of files) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field || 'cover'}"; ` +
      `filename="${file.filename || 'cover.png'}"\r\n` +
      `Content-Type: ${file.contentType || 'image/png'}\r\n\r\n`
    ));
    parts.push(file.content);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(parts),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }
  };
}

module.exports = {
  ROOT_DIR,
  ADMIN_USERNAME,
  ADMIN_PASSWORD,
  TEST_ENV,
  CookieJar,
  TestClient,
  randomString,
  randomUsername,
  randomPassword,
  startHttpServer,
  createMemoryDatabase,
  createTestContext,
  createUser,
  loginAs,
  loginAsAdmin,
  createPublishedNovel,
  createPublishedChapter,
  assertStatus,
  pngFixture,
  multipart
};
