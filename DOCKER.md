# 部署指南

面向自托管的完整运维手册：从零起一套、备份恢复、升级回滚、反代配置、故障排查。

日常开发与功能说明见 [README.md](README.md)，安全策略见 [SECURITY.md](SECURITY.md)。

---

## 目录

- [两种部署形态](#两种部署形态)
- [从零起一套](#从零起一套)
- [反向代理](#反向代理)
- [备份](#备份)
- [恢复](#恢复)
- [升级与回滚](#升级与回滚)
- [监控与日志](#监控与日志)
- [容量与扩展边界](#容量与扩展边界)
- [故障排查](#故障排查)

---

## 两种部署形态

| | `docker-compose.yml` | `docker-compose.production.yml` |
| --- | --- | --- |
| 监听 | `127.0.0.1:3111`（仅本机） | `0.0.0.0:80` / `:443` / `:443/udp` |
| TLS | 无，交给外部反代 | Caddy 自动申请与续期 |
| `COOKIE_SECURE` | 跟随 `.env`，默认 `false` | 固定 `true` |
| `TRUST_PROXY` | 跟随 `.env`，默认 `0` | 固定 `1` |
| 适用 | 已有 Nginx / Traefik / Caddy | 这台机器上只跑这个站 |

两者共用同一个 `novel-data` 数据卷与同一份 `.env`。

容器的安全基线在两个模板里是一样的：非 root 用户（`node`）、根文件系统只读、`no-new-privileges`、`/tmp` 为 32 MB tmpfs、日志按 10 MB × 3 轮转。Caddy 额外 `cap_drop: ALL` 后只补回 `NET_BIND_SERVICE`。

---

## 从零起一套

### 1. 准备 `.env`

```bash
cp .env.example .env
```

必改的是 `ADMIN_PASSWORD`：

```bash
openssl rand -base64 24
```

生产模式下这个密码要过强度校验（长度、字符种类、不能包含用户名），不合格进程直接退出，不会带着弱密码起来。

用 Caddy 那套还要设 `DOMAIN` 与 `ACME_EMAIL`，且 `DOMAIN` 的 A/AAAA 记录必须已经指向本机——Caddy 靠 HTTP-01 挑战签发证书，解析没生效就拿不到证书。

`.env` 建议 `chmod 600`。

### 2. 起服务

```bash
# 单机 HTTP
docker compose up -d

# 或：自动 HTTPS
docker compose -f docker-compose.production.yml up -d
```

### 3. 确认健康

```bash
docker compose ps                       # 状态应为 healthy
curl -fsS http://127.0.0.1:3111/health  # {"status":"ok","time":"..."}
```

`/health` 会真的执行一次 `SELECT 1`，数据库不可用时返回 503。容器的 HEALTHCHECK 用的就是它：15 秒启动宽限，之后每 30 秒一次，连续 3 次失败标记 unhealthy。

### 4. 完成首个管理员

用 `.env` 里的账号密码登录，系统会强制要求改密（首个管理员被标记为「必须改密」）。改完之后：

```bash
# 把初始密码从 .env 中清掉或替换为一个占位串
```

留着不改的风险是：`.env` 泄露就等于管理员失守，而这个文件通常比数据库更容易被误提交或误打包。

---

## 反向代理

自带的 Caddy 已经配好，用外部反代时注意四件事。

**1. 传递真实客户端 IP。** 应用的限流按来源 IP 计数。没有正确的 `X-Forwarded-For`，所有请求会被当成同一个来源，一个用户就能把全站限流额度耗尽。

**2. 同时设 `TRUST_PROXY=1`。** 这是 Express 信任代理头的开关。只配了反代但没设这个变量，`req.ip` 拿到的仍是代理的内网地址，效果和第 1 点缺失一样。

**3. 设 `COOKIE_SECURE=true`。** 缺了它会话 Cookie 没有 Secure 标记，HSTS 响应头也不会发。启动日志里会有一条警告提示这个组合不对。

**4. 不要缓存 `/api/**` 与 `/sw.js`。** 应用已经对这些响应发了 `no-store`，但有些反代默认配置会无视它。`/sw.js` 被缓存会导致客户端永远发现不了新版本。

Nginx 示例：

```nginx
server {
    listen 443 ssl http2;
    server_name novels.example.com;

    ssl_certificate     /etc/letsencrypt/live/novels.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/novels.example.com/privkey.pem;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;

    # 封面上传 2 MB，留些余量
    client_max_body_size 4m;

    location / {
        proxy_pass http://127.0.0.1:3111;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
```

对应 `.env`：

```
COOKIE_SECURE=true
TRUST_PROXY=1
```

应用自身不做 HTTP → HTTPS 跳转，这件事留给反代。

---

## 备份

要备份的是两样东西：SQLite 数据库文件和 `covers/` 目录。前者在 `/app/data/novel.db`，后者在 `/app/data/covers/`，都在 `novel-data` 卷里。

### 关于 WAL：不要直接拷 .db 文件

数据库跑在 WAL 模式下，最近的写入可能还在 `novel.db-wal` 里没合并回主文件。运行中直接 `cp novel.db` 会拿到一个**缺最近写入、且可能不一致**的快照。三个文件（`.db` / `.db-wal` / `.db-shm`）一起拷也不可靠——它们不是同一瞬间的状态。

正确做法是让 SQLite 自己导出一份一致快照：

```bash
docker compose exec -T novel-platform node -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync('/app/data/novel.db');
  db.exec(\"VACUUM INTO '/tmp/backup.db'\");
  db.close();
"
docker compose cp novel-platform:/tmp/backup.db "./novel-$(date +%F).db"
docker compose exec -T novel-platform rm -f /tmp/backup.db
```

`VACUUM INTO` 在一个事务里把整库写到新文件，产物是干净的单文件（不带 WAL），且顺带做了整理压缩。服务无需停机。

### 封面

```bash
docker compose exec -T novel-platform tar -cf - -C /app/data covers > "./covers-$(date +%F).tar"
```

### 一个可直接用的备份脚本

```bash
#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR=/var/backups/novel
KEEP_DAYS=30
STAMP=$(date +%F-%H%M)
mkdir -p "$BACKUP_DIR"

docker compose exec -T novel-platform node -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync('/app/data/novel.db');
  db.exec(\"VACUUM INTO '/tmp/backup.db'\");
  db.close();
"
docker compose cp novel-platform:/tmp/backup.db "$BACKUP_DIR/db-$STAMP.db"
docker compose exec -T novel-platform rm -f /tmp/backup.db
docker compose exec -T novel-platform tar -cf - -C /app/data covers \
  | gzip > "$BACKUP_DIR/covers-$STAMP.tar.gz"

find "$BACKUP_DIR" -type f -mtime "+$KEEP_DAYS" -delete
```

挂到 crontab：

```
17 4 * * * /usr/local/bin/novel-backup.sh >> /var/log/novel-backup.log 2>&1
```

**备份没验证过就不算备份。** 至少做一次完整的恢复演练，并定期抽查：

```bash
sqlite3 ./novel-2026-07-29.db 'PRAGMA integrity_check;'   # 期望 ok
```

`.env` 也要单独备份（里面有初始管理员凭据），但不要和数据库放在同一个可公开访问的位置。

---

## 恢复

恢复要停机——不能往一个正在被打开的数据库上覆盖文件。

```bash
# 1. 停应用（保留卷）
docker compose down

# 2. 先把当前状态挪走，别直接覆盖，留一条退路
docker run --rm -v novel-platform_novel-data:/data -v "$PWD:/host" alpine \
  sh -c 'mv /data/novel.db /data/novel.db.before-restore 2>/dev/null; \
         rm -f /data/novel.db-wal /data/novel.db-shm'

# 3. 放入备份
docker run --rm -v novel-platform_novel-data:/data -v "$PWD:/host" alpine \
  cp /host/novel-2026-07-29.db /data/novel.db

# 4. 恢复封面
docker run --rm -v novel-platform_novel-data:/data -v "$PWD:/host" alpine \
  sh -c 'rm -rf /data/covers && tar -xzf /host/covers-2026-07-29.tar.gz -C /data'

# 5. 文件属主要是容器内的 node（uid 1000）
docker run --rm -v novel-platform_novel-data:/data alpine \
  chown -R 1000:1000 /data

# 6. 起服务并确认
docker compose up -d
curl -fsS http://127.0.0.1:3111/health
```

卷名默认是 `<项目目录名>_novel-data`，用 `docker volume ls` 确认。

第 2 步删掉遗留的 `-wal` / `-shm` 是必要的：它们和新放入的 `.db` 不匹配，留着会让 SQLite 打开失败或读到错乱数据。

确认恢复无误后再删 `novel.db.before-restore`。

---

## 升级与回滚

### 升级

```bash
# 1. 先备份，这一步不要省
/usr/local/bin/novel-backup.sh

# 2. 拉新代码并重建
git pull
docker compose build
docker compose up -d

# 3. 确认
docker compose ps
curl -fsS http://127.0.0.1:3111/health
docker compose logs --tail=50 novel-platform
```

建表语句是幂等的（`CREATE TABLE IF NOT EXISTS`），启动时自动执行，不需要单独的迁移命令。

`Dockerfile` 里的基础镜像锁了 digest。要跟进上游安全更新，改那一行的 digest，别只改 tag。

前端资源以 `no-cache` + ETag 下发，升级后浏览器立刻拿到新代码。已安装 PWA 的用户会看到「有新版本可用」的提示，点击后刷新接管；`/static` 下的代码走 network-first，即使旧 Service Worker 还在也不会加载到旧 JS。

### 回滚

代码回滚很直接：

```bash
git checkout <上一个可用的 tag>
docker compose build
docker compose up -d
```

**但数据不会自动回滚。** 如果新版本改过表结构或写入了新格式的数据，旧代码读它可能出错。因此：

- 升级前的备份是回滚的唯一依据
- 数据出问题时，按上面[恢复](#恢复)的流程回到备份点，而不是指望代码回退能把数据带回去
- 回滚窗口越短损失越小；升级后先盯几分钟日志再离开

用 tag 部署可以让回滚更快：

```bash
IMAGE_TAG=v1.2.0 docker compose up -d      # 升
IMAGE_TAG=v1.1.0 docker compose up -d      # 退
```

---

## 监控与日志

### 日志

日志走 stdout / stderr，由 Docker 的 json-file 驱动收集，单文件 10 MB、保留 3 份。

```bash
docker compose logs -f novel-platform          # 跟随
docker compose logs --since 1h novel-platform  # 最近一小时
docker compose logs --tail=200 novel-platform
```

值得关注的几类输出：

| 内容 | 含义 |
| --- | --- |
| `⚠️ Cookie Secure 未启用` | 公网部署下必须处理 |
| `⚠️ TRUST_PROXY=1 但 COOKIE_SECURE 未启用` | 反代配置不完整 |
| `[maintenance] { sessions, notifications, audits }` | 每小时一次的清理，正常 |
| `[maintenance] 执行失败` | 数据库可能有问题，去查 |
| `未捕获异常` / `未处理 Promise 拒绝` | 进程会走优雅停机后退出，容器重启 |

应用不记录访问日志，需要的话在反代层开。

### 健康检查

```bash
watch -n 30 'curl -fsS http://127.0.0.1:3111/health || echo DOWN'
```

接外部监控就监这个端点。它验证的是「进程活着且数据库可读」，比单纯的 TCP 探活有意义。

### 要盯的指标

- 容器 unhealthy 或反复重启
- 卷剩余空间（章节是文本，增长慢；封面是主要占用）
- 数据库文件大小与 `-wal` 大小；`-wal` 长期不回落说明有长事务
- 后台首页的待审计数——积压会拖慢作者发布

```bash
docker stats --no-stream novel-platform-novel-platform-1
docker system df -v | grep novel-data
```

---

## 容量与扩展边界

**只能单实例。** SQLite 同一时刻只允许一个写入者，多个容器指向同一个数据库文件会在写入上互锁，表现为大量 `SQLITE_BUSY` 和请求超时。`docker compose up --scale novel-platform=2` 不要用。

能做的是纵向扩容：给容器更多 CPU 与内存。读多写少的小说站在这个模式下能撑相当大的量——正文渲染在服务端做且结果可缓存，热路径基本是索引点查。

不能做的是：多实例、多可用区、读写分离。这些都要先换掉数据库。届时需要动的是 `db/` 目录：13 个仓储模块封装了所有 SQL，路由层不直接拼 SQL，替换有明确边界，但 FTS5 全文检索与二元组分词那部分需要重写。

其他硬限制：

| 项 | 值 | 位置 |
| --- | --- | --- |
| 请求体 | 256 KB | `app.js` |
| 封面文件 | 默认 2 MB（可调 64 KB – 8 MB） | 后台设置 |
| 章节字符数 | 默认 60000（可调 1000 – 200000） | 后台设置 |
| 请求超时 | 30 秒 | `server.js` |
| 会话 | 空闲 12 小时 / 绝对 7 天 | `lib/auth.js` |
| 通知留存 | 已读满 90 天清理 | 定时维护 |
| 审计日志留存 | 365 天 | 定时维护 |

限流是**进程内存**里的滑动窗口，重启即清空。这对单实例部署是够的；如果哪天做了多实例，限流需要换成共享存储，否则额度会被放大成实例数倍。

---

## 故障排查

**容器起不来，日志写 `ADMIN_PASSWORD is required`**
`.env` 缺这一项，或 compose 没读到。确认 `.env` 与 compose 文件同目录，`docker compose config` 可以看到最终注入的变量。

**日志写 `ADMIN_PASSWORD is not strong enough`**
生产模式下的强度校验没过。换一个更长、字符种类更多、且不包含用户名的口令。

**健康检查一直 unhealthy**
```bash
docker compose logs --tail=100 novel-platform
docker compose exec novel-platform ls -la /app/data
```
常见原因是数据卷的属主不对（应为 uid 1000），手工恢复数据后尤其容易踩到。

**大量 `SQLITE_BUSY` / 写操作超时**
检查是否不小心跑了多个实例指向同一个卷；或有外部进程（比如手工开的 `sqlite3` 会话）持着写锁没退出。

**磁盘满了**
先看是不是封面占的：
```bash
docker compose exec novel-platform du -sh /app/data /app/data/covers
```
其次看日志卷。数据库本身的膨胀可以用 `VACUUM INTO` 生成紧凑副本后替换（按[恢复](#恢复)流程操作，需要停机）。

**改了代码但页面没变**
先确认镜像重建过（`docker compose build` 而不只是 `up -d`）。浏览器侧如果卡在旧版本，DevTools → Application → Service Workers → Unregister 后强制刷新。

**用户反馈登录后立刻掉线**
`COOKIE_SECURE=true` 但站点实际是 HTTP 访问，Cookie 被浏览器丢弃。要么上 HTTPS，要么把这个变量改回 `false`（仅限内网）。

**PWA 装不上**
必须 HTTPS。检查 `/manifest.webmanifest` 返回 200 且 `Content-Type: application/manifest+json`，`/sw.js` 返回 200 且带 `Service-Worker-Allowed: /`。反代若缓存或改写了这两个响应会导致安装失败。

```bash
curl -sI https://your-domain/manifest.webmanifest
curl -sI https://your-domain/sw.js
```


