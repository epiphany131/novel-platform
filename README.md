# 墨阅书斋 · Novel Platform

[**English**](README.en.md) · [部署指南](DOCKER.md) · [安全说明](SECURITY.md)

---

自托管的中文小说发布与阅读平台。多作者开放注册、管理员审核运营、全文检索、沉浸式阅读，并且是一个可安装到手机的 PWA。

单容器部署，零外部依赖：数据库是 Node 22 内置的 `node:sqlite`，前端是原生 ESM，没有构建步骤，运行时依赖只有 3 个（express、busboy、dotenv）。

```bash
cp .env.example .env      # 修改 ADMIN_PASSWORD
docker compose up -d      # 访问 http://127.0.0.1:3111
```

Docker 镜像自动构建于 GitHub Container Registry：

```bash
docker pull ghcr.io/epiphany131/novel-platform:latest
```

---

## 目录

- [功能](#功能)
- [技术栈与架构](#技术栈与架构)
- [快速开始](#快速开始)
- [安装到手机（PWA）](#安装到手机pwa)
- [环境变量](#环境变量)
- [站点设置](#站点设置)
- [外部书源](#外部书源)
- [目录结构](#目录结构)
- [本地开发](#本地开发)
- [测试](#测试)
- [部署](#部署)
- [安全](#安全)
- [常见问题](#常见问题)
- [许可](#许可)

---

## 功能

### 读者

- 首页编辑精选、分类浏览、多维排序的书库
- 全文检索：作品名 / 简介 / 作者 / 章节正文，中文按二元组分词，命中处高亮
- 榜单：热门、新书、完结、评分
- 书架收藏 + 阅读进度自动续读（登录用户存服务端，游客存本地）
- 章节评论、楼中楼回复、评分打分、内容举报
- 站内通知：作品过审、章节被评论、举报处理结果

### 阅读体验

- 章节正文用 Markdown 写，服务端渲染为受控 HTML 子集后输出
- 字号、行距、页宽、字体可调，暗色阅读模式，设置存 localStorage
- 目录抽屉、上下章键盘翻页、滚动进度记忆
- 离线续读：读过的章节断网后仍可打开

### 作者（创作中心 `/studio`）

- 作品的创建、编辑、封面上传、提交审核、删除
- 章节的草稿、编辑、排序、提交、删除；字数自动统计（中文按字、英文按词）
- 数据面板：浏览量、收藏数、评分分布与近期趋势

### 管理员 / 审核员（`/admin`）

- 待审队列：作品与章节的通过 / 驳回，驳回附理由并通知作者
- 评论治理：隐藏、删除、按状态筛选
- 举报处理：受理、处置、留档
- 用户管理：改角色（reader / author / moderator / admin）、禁言、封禁
- 分类与敏感词维护；敏感词命中可选择拦截或转人工复审
- 站点设置：站名、标语、注册开关、审核策略、封面大小上限、章节字数上下限等
- 外部书源：可选开启维基文库、Project Gutenberg 等公版源，独立分区展示，内容不入库
- 审计日志：谁在什么时候对什么做了什么，含 IP 与 User-Agent

---

## 技术栈与架构

| 层 | 选择 | 说明 |
| --- | --- | --- |
| 运行时 | Node.js ≥ 22.13 | 需要内置的 `node:sqlite` |
| Web 框架 | Express 4.22.2 | 精确锁版本 |
| 数据库 | `node:sqlite` 的 `DatabaseSync` | WAL 模式，无外部数据库进程 |
| 全文检索 | SQLite FTS5 | 应用层做中文二元组分词后入索引 |
| 前端 | 原生 ESM + 手写路由 | 无打包、无框架、不向浏览器发任何 npm 包 |
| 上传 | busboy 1.6.0 | 流式解析，边读边校验 |
| 容器 | node:22-alpine（digest 锁定） | 单容器，只挂一个数据卷 |

请求经过的顺序：安全响应头 → Host 头校验 → body 解析 → 限流 → 静态资源 → PWA 资源 → 健康检查 → `/api/*` → SPA 兜底 HTML。

服务端只输出 JSON 与一份不变的 `index.html`，页面由前端路由渲染。章节正文是唯一例外——Markdown 在服务端转成受控 HTML 子集再下发，前端不做 Markdown 解析，因此 CSP 不需要放开脚本的 `unsafe-inline`。

### 为什么是 SQLite

单机可承载的读量远超一般自建站点的需要，代价是**只能单实例写入**。这个取舍是明确的：省掉一个数据库进程、一套连接配置和一份独立备份方案，换掉水平扩展能力。如果预期要多实例并发写，应当换数据库，而不是加机器。

---

## 快速开始

前提：Docker 与 Docker Compose。

```bash
cp .env.example .env
```

编辑 `.env`，**必须**改掉 `ADMIN_PASSWORD`（至少 12 位随机串；`NODE_ENV=production` 下服务端会做强度校验，不合格直接拒绝启动）：

```bash
openssl rand -base64 24
```

```bash
docker compose up -d
docker compose logs -f novel-platform
```

默认监听 `127.0.0.1:3111`，只对本机开放，需自行接反向代理。公网部署见 [DOCKER.md](DOCKER.md)。

首次启动会用 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 建管理员账号并标记「必须改密」，首次登录即被要求改密。改完请同步清理 `.env` 里的初始密码。

---

## 安装到手机（PWA）

本站是可安装的 Web 应用，安装后从桌面图标全屏启动，没有浏览器地址栏，读过的章节断网也能继续看。

**前提：必须是 HTTPS**（`localhost` 例外）。纯 HTTP 站点浏览器不会注册 Service Worker，也不会给安装入口。

- **Android / Chrome、Edge**：浏览器菜单 →「安装应用」或「添加到主屏幕」。站点也会在合适的时机弹一次安装提示，关掉后 14 天内不再打扰。
- **iPhone / iPad Safari**：分享菜单 →「添加到主屏幕」。iOS 不支持自动安装提示，站点会在停留一段时间后给一次文字提示。注意必须是 Safari，其他浏览器的「添加到主屏幕」不会以独立应用方式启动。
- **桌面 Chrome / Edge**：地址栏右侧的安装图标。

安装后的行为：

| 场景 | 表现 |
| --- | --- |
| 窄屏或已安装 | 底部出现五格标签栏（首页 / 书库 / 榜单 / 书架 / 我的），顶栏折叠导航收起 |
| 阅读页 | 标签栏与顶栏一并让位给正文 |
| 刘海屏 / 手势条 | 顶栏与标签栏按 `safe-area-inset` 自动留白 |
| 断网 | 底部提示「当前处于离线状态」，已缓存章节仍可打开，未缓存的页面落到 `/offline` |
| 有新版本 | 弹「有新版本可用 · 立即刷新」，点了才刷新，不打断正在读的章节 |

### 缓存策略

Service Worker 按资源性质分开处理，**不缓存任何与登录态相关的接口**（书架、通知、创作中心、后台、阅读进度），避免同一台设备上多个账号之间数据串味。这一点由测试 `test/pwa.test.js` 守住。

| 资源 | 策略 | 理由 |
| --- | --- | --- |
| `/static/**`（CSS / JS） | network-first | ESM 没有内容指纹，先给缓存会导致新 HTML 配旧 JS |
| 图标、manifest | stale-while-revalidate | 几乎不变，先给缓存最快 |
| 章节正文与目录 | network-first，成功即缓存，上限 120 条 | 联网取最新，断网续读 |
| 封面图 | cache-first | 文件名是 UUID，内容不会变 |
| 其余 `/api/**`、所有非 GET | 不拦截 | 涉及登录态或写操作 |

### 重新生成图标

图标由脚本直接画出 PNG，不依赖任何图像库：

```bash
node scripts/generate-icons.js
```

输出到 `public/icons/`：`icon-192`、`icon-512`、`icon-maskable-512`（Android 自适应图标，内容收在中央 80% 安全区）、`apple-touch-icon`（180×180）、`favicon-32`。改配色或图形直接改脚本顶部的常量。

---

## 环境变量

只有 `ADMIN_PASSWORD` 是必填的，其余都有默认值。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ADMIN_PASSWORD` | 无，**必填** | 首个管理员的初始密码。生产环境下会强度校验 |
| `ADMIN_USERNAME` | `admin` | 首个管理员用户名 |
| `PORT` | `3111` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址。容器内保持默认，对外暴露由 compose 的端口映射控制 |
| `DB_PATH` | `./data/novel.db` | SQLite 文件路径。容器内是 `/app/data/novel.db` |
| `NODE_ENV` | 无 | 设为 `production` 才启用密码强度校验等生产检查 |
| `COOKIE_SECURE` | `false` | HTTPS 部署必须设为 `true`，同时启用 HSTS 响应头 |
| `TRUST_PROXY` | `0` | 位于反向代理之后时设为 `1`，否则限流会把所有人算作同一个 IP |
| `SITE_NAME` | `墨阅书斋` | 仅用于首次初始化，之后由后台设置接管 |
| `ALLOW_REGISTRATION` | `true` | 同上，仅首次初始化生效 |
| `COVER_MAX_FILE_SIZE` | `2097152` | 同上。范围 64 KB – 8 MB |

`SEED_DEMO` / `DEMO_AUTHOR_USERNAME` / `DEMO_AUTHOR_PASSWORD` 只在 `npm run seed` 时使用，见[本地开发](#本地开发)。

`SITE_NAME`、`ALLOW_REGISTRATION`、`COVER_MAX_FILE_SIZE` 三个变量只在数据库首次初始化时读取。库建好之后改这些环境变量不会有任何效果，要去后台的站点设置里改。

`.env` 不要提交到版本库（`.gitignore` 已经排除）。

---

## 站点设置

后台 `/admin/settings` 里的可调项，全部落库，改完立即生效：

- **展示**：站名、标语、站点描述、页脚文字、ICP 备案号、联系邮箱
- **注册**：是否开放注册、新用户是否直接获得作者权限
- **审核**：作品是否需审核（默认需要）、章节是否需审核（默认不需要）、评论是否需审核
- **互动**：是否允许评论、是否允许评分
- **限额**：封面文件上限（64 KB – 8 MB）、章节最少字数（默认 100）、章节最多字符数（默认 60000）、首页精选条数（4 – 24）

设置项是白名单校验的，未知键会被拒绝，不会被写进数据库。

---

## 外部书源

外部书源是可选功能，默认关闭。开启后，前端会出现独立的「书源」入口，读者可以搜索和阅读站外公版作品。外部作品**不会进入首页精选、榜单、站内搜索或书架**，也不会写入 SQLite 数据库。

### 内置源

| 书源 | 内容性质 | 说明 |
| --- | --- | --- |
| 维基文库（Wikisource） | CC BY-SA 等自由授权文本 | 中文公版/自由授权作品较多，正文在本站阅读页展示，页面标明来源与授权 |
| Project Gutenberg | 以公有领域文本为主 | 主要是英文作品；本站按纯文本段落自动分页 |
| 笔下文学网 | 部署方自行确认 | 笔趣阁风格的中文 HTML 源，支持搜索、目录与站内阅读；默认 `www.bxwx9.org` |

公版与自由授权的判断会受到地区法律影响。开启前请确认你的部署地区允许这样展示，并保留来源、授权与原文链接。第三方 HTML 源的授权由部署方自行确认。

### 开启方式

1. 用管理员账号进入 `/admin/settings`。
2. 在「外部书源」里开启「开启外部书源」。
3. 保存后刷新页面，主导航会显示「书源」。

接口层也受这个开关保护：关闭时 `/api/sources/:sourceId/*` 返回 403。

内置中文 HTML 源默认访问 `https://www.bxwx9.org`。镜像域名变化时，可在启动环境中设置 `BIXIA_HOST=你的域名`；系统只接受主机名并仍会执行 HTTPS、域名白名单、DNS/IP、超时、体积和 HTML 清洗校验。该源的授权状态不是本站替部署方确认的，开启前请自行核实。

### 不落库保证

外部作品的搜索结果、目录、正文只进入进程内存缓存：

- 缓存是 LRU + TTL，进程重启即消失。
- 不写入 `novels` / `chapters` / FTS5 索引。
- 不支持加入书架、评分、评论。
- 阅读进度只保存在浏览器 `localStorage`。

这意味着外部作品不会污染本站原创内容库，也不会在站内搜索和榜单里出现。

### 自配置书源

可以通过环境变量 `EXTERNAL_SOURCES` 添加自配置书源。它必须是 JSON 数组，每项声明允许访问的 host、搜索规则与目录规则。例如：

```json
[
  {
    "id": "custom-demo",
    "name": "自配置示例源",
    "homepage": "https://example.org/",
    "hosts": ["example.org"],
    "license": "由部署方自行确认",
    "attribution": "目录信息来自 example.org，正文请前往原站阅读。",
    "search": {
      "url": "https://example.org/search?q={query}",
      "item": "<a href=\"([^\"]+)\">([^<]+)</a>",
      "title": 2,
      "link": 1
    },
    "detail": {
      "chapterItem": "<a href=\"([^\"]+)\">([^<]+)</a>",
      "title": 2,
      "link": 1
    }
  }
]
```

自配置源**只提供搜索、元数据与目录，不代理正文**。进入章节时会提示读者前往原站阅读。这样做是有意限制：任意第三方站点的版权状态无法由代码判断，不能把正文剥离原站语境后从本站域名重新分发。

---

## 目录结构

```
novel-platform/
├── server.js              进程入口：环境校验、启动、定时维护、优雅停机
├── app.js                 Express 装配：安全头、限流、静态资源、路由挂载
├── db/
│   ├── index.js           连接、建表、装配仓储、维护与总览统计
│   ├── schema.js          全部建表语句与默认分类
│   └── repos/             13 个仓储模块，一张表或一组表一个文件
├── lib/
│   ├── auth.js            会话、CSRF、登录挑战、角色守卫
│   ├── password.js        scrypt 散列（参数内嵌在散列串里）、强度校验
│   ├── markdown.js        Markdown → 受控 HTML 子集
│   ├── moderation.js      敏感词 Aho-Corasick 自动机
│   ├── search.js          二元组分词与命中高亮
│   ├── validate.js        清洗与校验（按码点计长度）
│   ├── settings.js        设置白名单与类型归一
│   ├── cover.js           封面图校验（读文件头判类型与尺寸）
│   ├── rate-limit.js      内存滑窗限流
│   ├── http.js            wrap / fail / collect / audit 等响应helper
│   ├── present.js         对外字段裁剪
│   └── session.js         会话令牌工具
├── routes/                7 个路由模块，共 60 余个接口
├── public/
│   ├── index.html         唯一的 HTML
│   ├── manifest.webmanifest
│   ├── sw.js              Service Worker
│   ├── icons/             生成的 PWA 图标
│   └── static/
│       ├── css/           app.css（全站）、reader.css（阅读器）
│       └── js/            app.js 路由与骨架、api.js、ui.js、pwa.js、views/
├── scripts/
│   ├── seed.js            可选演示数据（默认拒绝执行）
│   ├── reset-password.js  重置口令并吊销会话（忘记密码时用）
│   └── generate-icons.js  零依赖 PNG 图标生成
├── test/                  15 个测试文件
├── Dockerfile
├── docker-compose.yml              单机 HTTP
├── docker-compose.production.yml   Caddy 自动 HTTPS
└── Caddyfile
```

---

## 本地开发

需要 Node.js ≥ 22.13（`node:sqlite` 在更早版本不可用）。

```bash
npm install
ADMIN_PASSWORD='本地随便一个长口令' npm run dev
```

`npm run dev` 用 `node --watch`，改服务端代码会自动重启。前端没有构建步骤，改完刷新即可。

数据库默认落在 `./data/novel.db`，`data/` 已被 git 忽略。

### 演示数据

```bash
SEED_DEMO=true DEMO_AUTHOR_PASSWORD='一个强口令' npm run seed
```

不设 `SEED_DEMO=true` 时脚本直接退出，不写任何数据——避免误在生产库上跑。作者名可用 `DEMO_AUTHOR_USERNAME` 指定，默认「墨客青舟」。

### 前端调试注意

Service Worker 会缓存 `/static` 下的代码。开发时若发现改动不生效，在 DevTools 的 Application → Service Workers 勾选 "Update on reload"，或直接 Unregister。生产环境不受影响：代码走 network-first，联网时永远拿到最新版本。

---

## 测试

```bash
npm test
```

180 个用例，覆盖认证与会话、权限边界、创作流程、审核流程、评论与评分、检索与分词、Markdown 渲染与 XSS、敏感词、封面上传（含格式/大小/尺寸拒绝）、密码强度、输入校验、安全响应头与 CSP、PWA 元数据与缓存策略、外部书源清洗/SSRF/缓存/解析/不落库契约。

用的是 `node --test`，无需额外测试框架。每个用例在独立的内存数据库上跑，互不干扰。

---

## 部署

单机 HTTP（默认，只绑本机，前面接你已有的反代）：

```bash
docker compose up -d
```

自带 Caddy 的自动 HTTPS（域名需已解析到本机，80/443 未被占用）：

```bash
# .env 里设好 DOMAIN 与 ACME_EMAIL
docker compose -f docker-compose.production.yml up -d
```

生产模板已经把 `COOKIE_SECURE=true` 和 `TRUST_PROXY=1` 固定住了。若用自己的反代，这两项要手动设对，否则会话 Cookie 会在 HTTPS 下缺少 Secure 标记，且限流会把所有访客算作同一个来源。

备份、恢复、升级回滚、反代配置要点、监控与日志，见 **[DOCKER.md](DOCKER.md)**。

健康检查：`GET /health`，会真的查一次数据库，返回 `{"status":"ok"}` 或 503。

---

## 安全

摘要如下，完整内容见 **[SECURITY.md](SECURITY.md)**。

- 密码用 scrypt 散列，参数随散列串一起存，便于日后提高强度并在登录时自动重算
- 会话是不可猜的随机令牌，服务端只存 SHA-256 摘要；空闲 12 小时、绝对 7 天过期
- 写操作双提交 CSRF；登录另用一次性 HMAC 挑战，防止在登录点上绕过
- 登录、注册、评论、搜索、写操作分别限流；用户名不存在时也执行同成本的 scrypt，压缩计时枚举的信号
- 章节 Markdown 只渲染到受控标签子集，属性白名单，`javascript:` 一类协议一律剥除
- CSP 不放开脚本的 `unsafe-inline`；另有 `X-Frame-Options: DENY`、`nosniff`、COOP/CORP、Permissions-Policy
- 封面上传读文件头判定真实类型，校验像素尺寸，拒绝伪装扩展名
- 校验 Host 头，阻断 Host 注入导致的缓存投毒
- 容器以非 root 用户运行，根文件系统只读，`no-new-privileges`
- 管理操作全量写审计日志，含操作人、IP、User-Agent

**没有默认密码。** `ADMIN_PASSWORD` 未设置时服务直接拒绝启动。

---

## 常见问题

**必须用 HTTPS 吗？**
局域网自用可以只跑 HTTP。但公网部署必须上 HTTPS：否则会话 Cookie 明文可截获，PWA 也无法安装（Service Worker 只在安全上下文注册）。

**能多开几个实例扛并发吗？**
不能。SQLite 只允许单写入者，多实例指向同一个文件会互相锁死。纵向加 CPU/内存可以，横向扩不行。真需要横向扩展要先换数据库。

**改了 `.env` 里的 `SITE_NAME` 没反应？**
它只在数据库首次初始化时读取。之后去 `/admin/settings` 改。

**手机上看不到「安装应用」入口？**
按顺序检查：是否 HTTPS、是否用 Safari（iOS 上其他浏览器不行）、是否已经安装过。Chrome 里可以在 DevTools → Application → Manifest 看到具体的不满足项。

**忘了管理员密码怎么办？**
带上新的 `ADMIN_PASSWORD` 重启不会重置已存在的账号。用 `scripts/reset-password.js`：

```bash
read -rs NEW_PASSWORD
docker compose exec -e NEW_PASSWORD="$NEW_PASSWORD" novel-platform node scripts/reset-password.js
unset NEW_PASSWORD
```

细节见 [SECURITY.md](SECURITY.md)。

**数据存在哪？直接拷走能行吗？**
在 `DB_PATH` 指向的 SQLite 文件加同目录的 `covers/`。**不要**在运行中直接拷贝 `.db` 文件——WAL 模式下会拿到不一致的快照。用 [DOCKER.md](DOCKER.md) 给的 `VACUUM INTO` 方式做热备份。

**章节为什么必须 100 字以上？**
后台设置里的 `chapterMinWords`，可以改到 0。

**审核队列一直有内容，能关掉审核吗？**
可以。`/admin/settings` 里关掉「作品需要审核」。开放注册 + 免审核意味着任何人都能直接把内容发到首页，自行权衡。

---

## 许可

MIT，见 [LICENSE](LICENSE)。

