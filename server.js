'use strict';

/** 生产服务器入口：初始化存储、启动 HTTP、定时维护、优雅停机。 */

require('dotenv').config();

const fs = require('node:fs/promises');
const path = require('node:path');
const Database = require('./db');
const { createApp } = require('./app');
const { checkPasswordStrength } = require('./lib/password');

const rootDir = __dirname;
const port = parsePort(process.env.PORT, 3111);
const host = process.env.HOST || '0.0.0.0';
const dataDir = path.join(rootDir, 'data');
const db = new Database();
let server;
let maintenanceTimer;
let shuttingDown = false;

function parsePort(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  return parsed;
}

function validateProductionEnvironment() {
  if (!process.env.ADMIN_PASSWORD) {
    throw new Error('ADMIN_PASSWORD is required');
  }
  if (process.env.NODE_ENV !== 'production') return;
  const strength = checkPasswordStrength(process.env.ADMIN_PASSWORD, {
    username: process.env.ADMIN_USERNAME || 'admin'
  });
  if (!strength.ok) throw new Error(`ADMIN_PASSWORD is not strong enough: ${strength.error}`);
  if (process.env.TRUST_PROXY === '1' && process.env.COOKIE_SECURE !== 'true') {
    console.warn('⚠️ TRUST_PROXY=1 但 COOKIE_SECURE 未启用；HTTPS 反向代理部署应将 COOKIE_SECURE=true');
  }
}

async function start() {
  validateProductionEnvironment();
  await fs.mkdir(path.join(dataDir, 'covers'), { recursive: true });
  await db.init();

  const app = createApp({ db, rootDir, env: process.env });
  server = app.listen(port, host, () => {
    console.log(`📚 ${db.getSettings().siteName} 已启动：http://${host}:${port}`);
    console.log(`💾 数据库：${db.dbPath}`);
    if (process.env.COOKIE_SECURE !== 'true') {
      console.warn('⚠️ Cookie Secure 未启用；公网部署请通过 HTTPS 并设置 COOKIE_SECURE=true');
    }
  });

  // 防止慢请求无限占用连接；正文上传上限小于 256 KB，30 秒足够。
  server.requestTimeout = 30_000;
  server.headersTimeout = 35_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 1_000;

  maintenanceTimer = setInterval(() => {
    try {
      const result = db.maintenance();
      if (result.sessions || result.notifications || result.audits) {
        console.log('[maintenance]', result);
      }
    } catch (error) {
      console.error('[maintenance] 执行失败：', error);
    }
  }, 60 * 60 * 1000);
  maintenanceTimer.unref();
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n收到 ${signal}，正在优雅停机…`);
  if (maintenanceTimer) clearInterval(maintenanceTimer);

  const forceTimer = setTimeout(() => {
    console.error('等待连接关闭超时，强制退出');
    process.exit(1);
  }, 15_000);
  forceTimer.unref();

  if (server) {
    server.closeIdleConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  db.close();
  clearTimeout(forceTimer);
  process.exit(0);
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (error) => {
  console.error('未捕获异常：', error);
  shutdown('uncaughtException');
});
process.on('unhandledRejection', (error) => {
  console.error('未处理 Promise 拒绝：', error);
  shutdown('unhandledRejection');
});

start().catch((error) => {
  console.error('启动失败：', error);
  db.close();
  process.exit(1);
});
