'use strict';

/** 认证：注册、登录、登出、当前用户、改密、个人资料。 */

const express = require('express');
const { verifyPassword, hashPassword, needsRehash, checkPasswordStrength } = require('../lib/password');
const { validateUsername, validateEmail, optionalLine, optionalText, cleanLine } = require('../lib/validate');
const { wrap, fail, badRequest, collect, audit } = require('../lib/http');
const { selfUser } = require('../lib/present');
const { clientKey } = require('../lib/rate-limit');

// 合法格式的固定哑散列。用户名不存在时仍执行同成本 scrypt，降低计时枚举风险。
const DUMMY_PASSWORD_HASH = `scrypt$16384$8$1$${'00'.repeat(16)}$${'00'.repeat(64)}`;

module.exports = function createAuthRoutes({ db, auth, limiters }) {
  const router = express.Router();

  /** 登录页先取一次 CSRF 挑战。 */
  router.get('/challenge', (req, res) => {
    const challenge = auth.issueLoginCsrf();
    res.setHeader('Set-Cookie', challenge.cookie);
    res.set('Cache-Control', 'no-store').json({ token: challenge.token });
  });

  router.get('/me', auth.optional, (req, res) => {
    if (!req.auth) return res.set('Cache-Control', 'no-store').json({ user: null });
    const user = db.users.findById(req.auth.user.id);
    if (!user) return res.set('Cache-Control', 'no-store').json({ user: null });
    return res.set('Cache-Control', 'no-store').json({
      user: selfUser(user, { unreadCount: db.notifications.countUnread(user.id) })
    });
  });

  router.post('/register', limiters.register, auth.loginCsrf, wrap(async (req, res) => {
    const settings = db.getSettings();
    if (!settings.allowRegistration) {
      return fail(res, 403, '站点当前已关闭注册', 'REGISTRATION_CLOSED');
    }

    const parsed = collect([
      ['username', validateUsername(req.body?.username)],
      ['email', validateEmail(req.body?.email)],
      ['displayName', optionalLine(req.body?.displayName, { field: '昵称', max: 30 })]
    ]);
    if (!parsed.ok) return badRequest(res, parsed.error);

    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const strength = checkPasswordStrength(password, { username: parsed.value.username });
    if (!strength.ok) return badRequest(res, strength.error);

    if (db.users.usernameTaken(parsed.value.username)) {
      return fail(res, 409, '该用户名已被注册', 'USERNAME_TAKEN');
    }

    // autoGrantAuthor 决定新用户能否直接创建作品，否则只是读者，需管理员提权。
    const role = settings.autoGrantAuthor ? 'author' : 'reader';
    const user = await db.users.create({
      username: parsed.value.username,
      password,
      email: parsed.value.email,
      displayName: parsed.value.displayName || parsed.value.username,
      role
    });

    db.users.markLogin(user.id);
    const issued = auth.issue(user);
    // 注册与登录时 req.auth 尚未建立，需显式带上操作人，
    // 否则审计日志的「操作人」一栏会退化成「（系统）」。
    audit(db, req, {
      action: 'user.register', targetType: 'user', targetId: user.id,
      actorId: user.id, actorName: user.username, detail: { role }
    });

    res.setHeader('Set-Cookie', [...issued.cookies, auth.clearLoginCsrfCookie()]);
    return res.status(201).set('Cache-Control', 'no-store').json({
      user: selfUser(db.users.findById(user.id), { unreadCount: 0 }),
      csrfToken: issued.csrfToken
    });
  }));

  router.post('/login', limiters.login, auth.loginCsrf, wrap(async (req, res) => {
    const username = cleanLine(req.body?.username);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!username || !password) return badRequest(res, '请输入用户名和密码');

    const user = db.users.findByUsername(username);
    // 用户不存在时也走一次 scrypt，避免通过响应时间枚举用户名。
    const storedHash = user?.password_hash || DUMMY_PASSWORD_HASH;
    const valid = await verifyPassword(password, storedHash);

    if (!user || !valid) {
      audit(db, req, {
        action: 'user.login_failed', targetType: 'user', targetId: user?.id || '',
        detail: { username: username.slice(0, 40) }
      });
      return fail(res, 401, '用户名或密码错误', 'INVALID_CREDENTIALS');
    }
    if (user.status === 'banned') {
      return fail(res, 403, user.ban_reason ? `账号已被封禁：${user.ban_reason}` : '账号已被封禁', 'ACCOUNT_BANNED');
    }

    if (needsRehash(user.password_hash)) {
      db.users.updatePasswordHash(user.id, await hashPassword(password));
    }
    db.users.markLogin(user.id);
    limiters.login.limiter.reset(clientKey(req));

    const issued = auth.issue(user);
    audit(db, req, {
      action: 'user.login', targetType: 'user', targetId: user.id,
      actorId: user.id, actorName: user.username
    });
    res.setHeader('Set-Cookie', [...issued.cookies, auth.clearLoginCsrfCookie()]);
    return res.set('Cache-Control', 'no-store').json({
      user: selfUser(db.users.findById(user.id), { unreadCount: db.notifications.countUnread(user.id) }),
      csrfToken: issued.csrfToken
    });
  }));

  router.post('/logout', auth.csrf, (req, res) => {
    auth.revoke(req);
    audit(db, req, { action: 'user.logout', targetType: 'user', targetId: req.auth.user.id });
    res.setHeader('Set-Cookie', auth.clearCookies());
    return res.set('Cache-Control', 'no-store').json({ success: true });
  });

  /** 登出所有其它设备。 */
  router.post('/logout-others', auth.csrf, (req, res) => {
    const removed = db.sessions.removeAllForUser(req.auth.user.id, req.auth.sessionHash);
    audit(db, req, { action: 'user.logout_others', targetType: 'user', targetId: req.auth.user.id, detail: { removed } });
    return res.json({ success: true, removed });
  });

  router.patch('/profile', auth.csrf, wrap(async (req, res) => {
    const parsed = collect([
      ['username', req.body?.username === undefined ? { ok: true, value: undefined } : validateUsername(req.body?.username)],
      ['displayName', optionalLine(req.body?.displayName, { field: '昵称', max: 30 })],
      ['email', validateEmail(req.body?.email)],
      ['bio', optionalText(req.body?.bio, { field: '个人简介', max: 500 })]
    ]);
    if (!parsed.ok) return badRequest(res, parsed.error);

    const patch = {};
    if (req.body?.username !== undefined) {
      const requested = parsed.value.username;
      if (requested !== req.auth.user.username && db.users.usernameTaken(requested)) {
        return fail(res, 409, '该用户名已被占用', 'USERNAME_TAKEN');
      }
      patch.username = requested;
      // 用户名与昵称同步：改用户名时昵称强制跟随，忽略表单里的昵称字段。
      patch.displayName = requested;
    } else if (req.body?.displayName !== undefined) {
      patch.displayName = parsed.value.displayName || req.auth.user.username;
    }
    if (req.body?.email !== undefined) patch.email = parsed.value.email;
    if (req.body?.bio !== undefined) patch.bio = parsed.value.bio;

    const updated = db.users.updateProfile(req.auth.user.id, patch);
    if (patch.displayName !== undefined || patch.username !== undefined) db.novels.reindexByAuthor(updated.id);
    return res.json({ user: selfUser(updated, { unreadCount: db.notifications.countUnread(updated.id) }) });
  }));

  router.post('/change-password', auth.csrf, wrap(async (req, res) => {
    const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

    const user = db.users.findById(req.auth.user.id);
    if (!user) return fail(res, 401, '请重新登录', 'UNAUTHENTICATED');
    if (!await verifyPassword(currentPassword, user.password_hash)) {
      return fail(res, 400, '当前密码不正确', 'INVALID_CREDENTIALS');
    }
    const strength = checkPasswordStrength(newPassword, { username: user.username });
    if (!strength.ok) return badRequest(res, strength.error);
    if (currentPassword === newPassword) return badRequest(res, '新密码不能与当前密码相同');

    await db.users.changePassword(user.id, newPassword);
    audit(db, req, { action: 'user.change_password', targetType: 'user', targetId: user.id });

    // 改密会作废所有会话（含当前），因此重新签发一个。
    const refreshed = db.users.findById(user.id);
    const issued = auth.issue(refreshed);
    res.setHeader('Set-Cookie', issued.cookies);
    return res.set('Cache-Control', 'no-store').json({
      success: true,
      csrfToken: issued.csrfToken,
      user: selfUser(refreshed, { unreadCount: db.notifications.countUnread(refreshed.id) })
    });
  }));

  return router;
};
