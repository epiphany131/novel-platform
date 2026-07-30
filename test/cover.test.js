'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  createTestContext, createUser, assertStatus, pngFixture, multipart, randomString, ROOT_DIR
} = require('./helpers');

/**
 * 上传测试需要真实落盘，因此把 rootDir 指向临时目录，
 * 但 public/ 仍要能被 express.static 找到，故把它软链/复制进去代价太大——
 * 这里只让 data/covers 落在临时目录，public 缺失不影响 API 测试。
 */
async function uploadContext(t) {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'novel-cover-'));
  await fsp.mkdir(path.join(tempRoot, 'data', 'covers'), { recursive: true });
  // 复用仓库里的 public 目录，让 SPA 静态资源仍可用。
  await fsp.symlink(path.join(ROOT_DIR, 'public'), path.join(tempRoot, 'public'), 'junction')
    .catch(() => fsp.mkdir(path.join(tempRoot, 'public'), { recursive: true }));

  const ctx = await createTestContext(t, {}, { rootDir: tempRoot });
  t.after(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const writer = await createUser(ctx.db, { role: 'author', prefix: 'cover' });
  const client = ctx.newClient();
  assertStatus(await client.login(writer.username, writer.password), 200);
  const created = await client.request('/api/studio/novels', {
    method: 'POST', csrf: true,
    body: { title: `封面测试作品${randomString(3)}`, synopsis: '用于验证封面上传流程的作品简介。' }
  });
  assertStatus(created, 201);
  return { ctx, client, writer, novel: created.json.novel, coversDir: ctx.coversDir };
}

function upload(client, novelId, files, fields) {
  const { body, headers } = multipart(files, fields);
  return client.request(`/api/studio/novels/${novelId}/cover`, {
    method: 'POST', csrf: true, headers, body
  });
}

test('合法 PNG 上传成功，文件名由服务端生成', async (t) => {
  const { client, novel, coversDir } = await uploadContext(t);
  const response = await upload(client, novel.id, [{ content: pngFixture(200, 280), filename: '../../evil name.png' }]);
  assertStatus(response, 200);

  assert.match(response.json.coverUrl, /^\/covers\/[0-9a-f-]{36}\.png$/, '文件名必须是服务端生成的 UUID');
  assert.equal(response.json.coverUrl.includes('evil'), false, '不得沿用客户端文件名');
  assert.equal(response.json.coverUrl.includes('..'), false);
  assert.equal(response.json.novel.coverUrl, response.json.coverUrl);

  const files = await fsp.readdir(coversDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[0-9a-f-]{36}\.png$/);
});

test('上传的封面可通过 /covers 访问，且带安全响应头', async (t) => {
  const { ctx, client, novel } = await uploadContext(t);
  const uploaded = await upload(client, novel.id, [{ content: pngFixture() }]);
  assertStatus(uploaded, 200);

  const fetched = await ctx.newClient().request(uploaded.json.coverUrl);
  assertStatus(fetched, 200);
  assert.match(fetched.headers.get('content-type') || '', /image\/png/);
  assert.equal(fetched.headers.get('x-content-type-options'), 'nosniff');
});

test('替换封面会删除旧文件，避免磁盘泄漏', async (t) => {
  const { client, novel, coversDir } = await uploadContext(t);
  const first = await upload(client, novel.id, [{ content: pngFixture(120, 160) }]);
  assertStatus(first, 200);
  const second = await upload(client, novel.id, [{ content: pngFixture(140, 180) }]);
  assertStatus(second, 200);
  assert.notEqual(first.json.coverUrl, second.json.coverUrl);

  const files = await fsp.readdir(coversDir);
  assert.equal(files.length, 1, '旧封面应被清理');
  assert.equal(`/covers/${files[0]}`, second.json.coverUrl);
});

test('删除封面同时清空数据库字段与磁盘文件', async (t) => {
  const { client, novel, coversDir } = await uploadContext(t);
  assertStatus(await upload(client, novel.id, [{ content: pngFixture() }]), 200);

  const removed = await client.request(`/api/studio/novels/${novel.id}/cover`, { method: 'DELETE', csrf: true });
  assertStatus(removed, 200);
  assert.equal(removed.json.coverUrl, '');
  assert.deepEqual(await fsp.readdir(coversDir), []);

  const view = await client.request(`/api/studio/novels/${novel.id}`);
  assert.equal(view.json.novel.coverUrl, '');
});

test('非图片内容即使伪装扩展名与 MIME 也被拒绝', async (t) => {
  const { client, novel, coversDir } = await uploadContext(t);
  const response = await upload(client, novel.id, [{
    content: Buffer.from('<?php system($_GET["c"]); ?>'),
    filename: 'shell.png',
    contentType: 'image/png'
  }]);
  assert.equal(response.status, 400);
  assert.equal(response.json.code, 'UNSUPPORTED_FORMAT');
  assert.deepEqual(await fsp.readdir(coversDir), [], '被拒绝的内容不得落盘');
});

test('SVG 与其它未支持格式被拒绝（SVG 可承载脚本）', async (t) => {
  const { client, novel } = await uploadContext(t);
  const response = await upload(client, novel.id, [{
    content: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    filename: 'x.svg',
    contentType: 'image/svg+xml'
  }]);
  assert.equal(response.status, 400);
  assert.equal(response.json.code, 'UNSUPPORTED_FORMAT');
});

test('超过大小上限的文件被中断，返回 413', async (t) => {
  const { ctx, client, novel, coversDir } = await uploadContext(t);
  const admin = ctx.newClient();
  const { loginAsAdmin } = require('./helpers');
  await loginAsAdmin(admin);
  assertStatus(await admin.request('/api/admin/settings', {
    method: 'PATCH', csrf: true, body: { coverMaxFileSize: 65536 }
  }), 200);

  // 随机像素几乎不可压缩，300×300 的 PNG 体积远超 64 KB。
  const response = await upload(client, novel.id, [{ content: pngFixture(300, 300, { noise: true }) }]);
  assert.equal(response.status, 413, response.text);
  assert.equal(response.json.code, 'FILE_TOO_LARGE');
  assert.deepEqual(await fsp.readdir(coversDir), []);
});

test('尺寸过小的图片被拒绝', async (t) => {
  const { client, novel } = await uploadContext(t);
  const response = await upload(client, novel.id, [{ content: pngFixture(20, 20) }]);
  assert.equal(response.status, 400);
  assert.equal(response.json.code, 'IMAGE_TOO_SMALL');
});

test('缺少文件字段时给出明确提示', async (t) => {
  const { client, novel } = await uploadContext(t);
  const response = await upload(client, novel.id, [], { note: '只有普通字段' });
  assert.equal(response.status, 400);
  assert.equal(response.json.code, 'NO_FILE');
});

test('非表单请求体不会击穿到 500', async (t) => {
  const { client, novel } = await uploadContext(t);
  const response = await client.request(`/api/studio/novels/${novel.id}/cover`, {
    method: 'POST', csrf: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cover: 'not-a-file' })
  });
  assert.equal(response.status, 400);
  assert.equal(response.json.code, 'INVALID_FORM');
});

test('不能给别人的作品上传封面', async (t) => {
  const { ctx, novel } = await uploadContext(t);
  const intruder = await createUser(ctx.db, { role: 'author', prefix: 'intruder' });
  const client = ctx.newClient();
  assertStatus(await client.login(intruder.username, intruder.password), 200);
  const response = await upload(client, novel.id, [{ content: pngFixture() }]);
  assert.equal(response.status, 403);
});

test('上传接口要求 CSRF 令牌', async (t) => {
  const { client, novel } = await uploadContext(t);
  const { body, headers } = multipart([{ content: pngFixture() }]);
  const response = await client.request(`/api/studio/novels/${novel.id}/cover`, {
    method: 'POST', headers, body
  });
  assert.equal(response.status, 403);
});

test('/covers 目录不能被路径穿越读取', async (t) => {
  const { ctx } = await uploadContext(t);
  const client = ctx.newClient();
  for (const target of [
    '/covers/../../package.json',
    '/covers/%2e%2e%2f%2e%2e%2fpackage.json',
    '/covers/..%5c..%5cpackage.json'
  ]) {
    const response = await client.request(target);
    assert.ok(response.status >= 400, `${target} 返回了 ${response.status}`);
    assert.equal((response.text || '').includes('"dependencies"'), false, '不得读到仓库文件');
  }
});
