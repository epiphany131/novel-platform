'use strict';

/**
 * 管理员口令重置：忘记口令时的唯一出路，需要在服务器上执行。
 *
 * 用法（口令通过环境变量传入，避免进入 shell 历史）：
 *   read -rs NEW_PASSWORD
 *   RESET_USERNAME=admin NEW_PASSWORD="$NEW_PASSWORD" node scripts/reset-password.js
 *   unset NEW_PASSWORD
 *
 * 重置后会同时吊销该用户的全部会话，被盗号的场景下这一步是必要的。
 */

require('dotenv').config();

const Database = require('../db');
const { checkPasswordStrength } = require('../lib/password');

async function main() {
  const username = process.env.RESET_USERNAME || process.env.ADMIN_USERNAME || 'admin';
  const password = process.env.NEW_PASSWORD;
  if (!password) {
    throw new Error('NEW_PASSWORD is required；请通过环境变量传入，不要写在命令行里');
  }

  const strength = checkPasswordStrength(password, { username });
  if (!strength.ok) throw new Error(`新口令不安全：${strength.error}`);

  const db = new Database();
  await db.init();
  try {
    const user = db.users.findByUsername(username);
    if (!user) throw new Error(`用户不存在：${username}`);

    await db.users.changePassword(user.id, password);
    const removed = db.sessions.removeAllForUser(user.id);
    console.log(`已重置 ${user.username} 的口令，并吊销 ${removed} 个会话。`);
    console.log('该用户需要重新登录；请同时清理 .env 中残留的旧口令。');
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error('重置失败：', error.message);
  process.exit(1);
});
