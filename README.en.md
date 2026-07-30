# InkRead · Novel Platform

> **墨阅书斋** — A self-hosted Chinese web novel publishing and reading platform.

Multi-author open registration, admin-moderated review workflow, full-text search, immersive reading, and installable as a PWA on your phone.

Single-container deployment, zero external dependencies: the database is Node 22's built-in `node:sqlite`, the frontend is vanilla ESM with no build step, and only 3 runtime dependencies (express, busboy, dotenv).

```bash
cp .env.example .env      # edit ADMIN_PASSWORD
docker compose up -d      # visit http://127.0.0.1:3111
```

Docker images are automatically built and published to GitHub Container Registry:

```bash
docker pull ghcr.io/epiphany131/novel-platform:latest
```

[**中文版**](README.md) · [Deployment guide](DOCKER.md) · [Security](SECURITY.md)

---

## Features

| Area | Capabilities |
|------|-------------|
| **Reader interaction** | Comments (with nested replies), ratings, favorites, reading progress sync, reports & notifications |
| **Content moderation & operations** | Role-based access (reader / author / moderator / admin), two-level review pipeline (novel + chapter), sensitive-word auto-filter (block / review / mask), featured picks, takedown & restore |
| **Discovery & search** | Full-text search (bigram Chinese tokenizer + FTS5), multi-dimension rankings, category & tag browsing, author pages |
| **Reading experience** | Server-rendered Markdown → controlled HTML subset, dark mode, adjustable font/size/width, chapter prev/next, PWA offline shell |
| **External sources** | Public-domain aggregator (Wikisource, Project Gutenberg, Chinese HTML source), opt-in custom regex engines, SSRF-hardened fetch layer |

### Reader Interaction

- Readers can comment on novels and individual chapters; replies are collapsed into two levels.
- Rate novels 1–5 stars; authors cannot rate their own works; ratings can be retracted.
- Add novels to personal bookshelf; "continue reading" on the homepage picks up where you left off.
- Reading progress is saved automatically with scroll percentage.
- Report inappropriate content; admins can dismiss or action reports.

### Content Moderation & Operations

- **Role system**: `reader` → `author` (auto-grant optional) → `moderator` → `admin`.
- **Review pipeline**: Draft → submit → moderator approve/reject → published. Optionally fully automatic (submit = publish).
- **Sensitive-word filter**: Aho-Corasick automaton. Each word can block, flag for review, or mask.
- **Featured picks**: Curated novels appear on the homepage; controls respect publish/review status.
- **Takedown**: Remove a published novel; it becomes invisible everywhere. Restore reverses it.

### Discovery & Search

- **Full-text search**: Chinese bigram tokenization (e.g. "小说" indexed as "小 说 小说"). Supports title + chapter body search. Drafts never indexed.
- **Rankings**: by word count, favorites, rating, newest, latest update — filterable by category.
- **Categories & tags**: novels tagged on creation; browsable tag clouds with usage counts.

### Reading Experience

- Chapters are written in **Markdown**, rendered server-side to a controlled HTML subset (headings, paragraphs, bold, italic, blockquotes, code, images, links — no raw HTML, no `javascript:`).
- Reader preferences (font, size, width, dark mode) persist in `localStorage`.
- PWA: installable, offline shell, service worker with network-first strategy for static assets.

---

## Tech Stack & Architecture

```
Container (node:22-alpine)
├── Express 4.22          HTTP server
├── node:sqlite           SQLite via DatabaseSync (no better-sqlite3)
├── busboy                Streaming cover upload
├── dotenv                .env config loading
├── Vanilla ESM frontend  No React/Vue, no bundler
└── Caddy (production)    Auto TLS, reverse proxy, static cache
```

| Layer | Choice | Rationale |
|-------|--------|-----------|
| Database | SQLite (`node:sqlite`) | Zero ops — a single file, no daemon. WAL mode for concurrent reads. |
| Auth | scrypt + SHA-256 session digests | Opaque tokens, no JWT to leak. Double-submit CSRF + HMAC login challenge. |
| Search | FTS5 + application-level bigram | No Elasticsearch. Good enough for single-server deployment. |
| SSRF defense | Host allowlist → HTTPS-only → DNS + IP validation → no redirects → streamed byte cap | Defence in depth for external source fetching. |
| Frontend | Vanilla ES modules | No build step. Ship what you write. `import` maps in the browser. |

---

## Quick Start

### Prerequisites

- Docker & Docker Compose (or Node 22+ for bare-metal)

### Docker (recommended)

```bash
cp .env.example .env
# Edit ADMIN_PASSWORD — must be at least 12 characters in production
docker compose up -d
```

Visit `http://127.0.0.1:3111`. Log in with `ADMIN_USERNAME` / `ADMIN_PASSWORD` from `.env`; you'll be forced to change the password on first login.

### Bare Metal

```bash
cp .env.example .env    # edit ADMIN_PASSWORD
npm install --production
node server.js
```

---

## Install to Phone (PWA)

Open the site in Chrome on Android → "Add to Home screen". The app works offline for previously visited chapters.

PWA metadata:

- `manifest.webmanifest` — dynamically lists the site name from settings
- Service Worker — caches the app shell, serves static assets network-first, never caches session-dependent APIs
- Offline fallback page at `/offline`

---

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ADMIN_PASSWORD` | **yes** | — | Min 12 chars in production, checked against common-password list |
| `ADMIN_USERNAME` | no | `admin` | First admin account username |
| `HTTP_BIND` | no | `127.0.0.1` | Bind address (use `0.0.0.0` inside Docker) |
| `HTTP_PORT` | no | `3111` | Port (changed from default 3000) |
| `COOKIE_SECURE` | no | `false` | Set `true` when behind HTTPS |
| `TRUST_PROXY` | no | `0` | Set `1` when behind a reverse proxy |
| `SITE_NAME` | no | `墨阅书斋` | Site name used in titles, manifest, etc. |
| `ALLOW_REGISTRATION` | no | `true` | Toggle open registration |
| `COVER_MAX_FILE_SIZE` | no | `2097152` | Max cover upload size in bytes (64 KB – 8 MB) |
| `EXTERNAL_SOURCES` | no | — | JSON array of custom source regex rules |
| `BIXIA_HOST` | no | `www.bxwx9.org` | Mirror host for the built-in Chinese HTML source |

---

## Site Settings

All configurable at runtime via `/admin/settings`:

| Setting | Type | Description |
|---------|------|-------------|
| `autoGrantAuthor` | bool | Auto-promote new users to author on registration |
| `allowRegistration` | bool | Open registration |
| `novelReview` | bool | Require moderation for novel submissions |
| `chapterReview` | bool | Require moderation for chapter submissions |
| `commentReview` | bool | Moderate all comments before publishing |
| `allowComments` | bool | Global comment toggle |
| `allowRatings` | bool | Global rating toggle |
| `enableExternalSources` | bool | Master switch for external book sources |

---

## External Book Sources

External sources (Wikisource, Project Gutenberg, Chinese HTML source) are proxied through a **SSRF-hardened fetch layer** and stored only in an in-memory LRU + TTL cache — **never persisted to the database**.

- Enable in `/admin/settings` → "External Sources".
- Disabled by default; all `/api/sources/:sourceId/*` return 403 when off.
- Built-in sources:
  - **Chinese Wikisource** — CC BY-SA 4.0, classical Chinese texts
  - **Project Gutenberg** — US public domain, mostly English
  - **Chinese HTML source** — default `www.bxwx9.org`, configurable via `BIXIA_HOST`
- Custom sources can be added via `EXTERNAL_SOURCES` env var (metadata + TOC only, no content proxying).

---

## Directory Layout

```
novel-platform/
├── server.js              Entry point: env validation, startup, maintenance, graceful shutdown
├── app.js                 Express assembly: security headers, rate limits, static files, routes
├── db/
│   ├── index.js           Connection, schema, repository wiring, maintenance & stats
│   ├── schema.js          All DDL statements & default categories
│   └── repos/             13 repository modules, one file per table group
├── lib/
│   ├── auth.js            Sessions, CSRF, login challenge, role guards
│   ├── password.js        scrypt hashing (params embedded), strength checks
│   ├── markdown.js        Markdown → controlled HTML subset
│   ├── moderation.js      Sensitive-word Aho-Corasick automaton
│   ├── search.js          Bigram tokenizer & highlight
│   ├── validate.js        Sanitization & length checks (by codepoint)
│   ├── settings.js        Setting whitelist & type coercion
│   ├── cover.js           Cover validation (read header for type & dimensions)
│   ├── rate-limit.js      In-memory sliding-window rate limiter
│   ├── http.js            Response helpers: wrap / fail / collect / audit
│   ├── present.js         Field projection for API responses
│   └── session.js         Session token utilities
├── routes/                7 route modules, 60+ endpoints
├── public/
│   ├── index.html         Single HTML entry
│   ├── manifest.webmanifest
│   ├── sw.js              Service Worker
│   ├── icons/             Generated PWA icons
│   └── static/
│       ├── css/           app.css (global), reader.css (reader)
│       └── js/            app.js (router + shell), api.js, ui.js, pwa.js, views/
├── scripts/
│   ├── seed.js            Optional demo data (disabled by default, guarded)
│   ├── reset-password.js  Reset password & revoke all sessions
│   └── generate-icons.js  Generate PWA icons from source SVG
├── data/
│   └── covers/            Uploaded cover images (UUID-named)
├── test/                  181 test cases, run with `node --test`
├── Dockerfile
├── docker-compose.yml
├── docker-compose.production.yml
├── Caddyfile
├── .env.example
├── LICENSE (MIT)
├── SECURITY.md
├── DOCKER.md
└── README.md (this file)
```

---

## Local Development

```bash
npm install
# No build step — edit static/js/ and reload
node server.js
# Test:
npm test              # all 181 tests
npm run test:watch    # watch mode (nodemon)
```

### Code Style

- ES modules (`require`) for Node backend, ES modules (`import`) for the frontend.
- 2-space indent, single quotes, semicolons.
- Backend test files co-located under `test/`.

---

## Testing

```text
181 test cases
181 pass
0 fail
```

Coverage includes: auth & sessions, permissions, creation pipeline, review pipeline, comments & ratings, search & tokenization, Markdown rendering & XSS, sensitive-word filter, cover upload (format/size/dimensions), password strength, input validation, security headers & CSP, PWA metadata & caching, external source sanitization/SSRF/cache/no-persistence contract.

Run with `node --test` (Node 22+ built-in test runner).

---

## License

MIT © 2026 Novel Platform contributors. See [LICENSE](LICENSE).

---

## Acknowledgements

- [Project Gutenberg](https://www.gutenberg.org/) & [Gutendex](https://gutendex.com/) for public domain book metadata and text.
- [Chinese Wikisource](https://zh.wikisource.org/) for CC BY-SA 4.0 classical texts.
- [Express](https://expressjs.com/), [node:sqlite](https://nodejs.org/api/sqlite.html), and the Node.js team.
