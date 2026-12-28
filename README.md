# MyNotes — Personal Lightweight Note App (Cloudflare Edition v2.0)

Local-first personal knowledge, code snippet, Markdown, and Excel-friendly note-taking web app deployed as a **single Unified Cloudflare Worker** (Static Assets + Hono API + D1 + R2 + Weekly Cron GC + Cloudflare Access Zero Trust).

## Architecture Overview

```text
[Browser: React 19 + Tiptap v2 + TanStack Table + Shiki + Dexie.js]
       │                                      ▲
       ├── (0 ms) IndexedDB Write + Outbox    │ (<5 ms Multi-tab BroadcastChannel)
       │                                      ▼
       ▼ (1.5s Debounced Push & Monotonic Delta Pull, redirect: 'manual')
[Cloudflare Access (Zero Trust Email OTP — Single Origin)]
       │
       ▼ (Verified CF-Access-Jwt-Assertion: signature + exp + aud + email)
[Unified Cloudflare Worker (Static Assets + Hono API + Weekly Cron GC)]
       ├── Static SPA Bundle                  ──► Workers Static Assets
       ├── SSOT Data, sync_seq, Revisions, FTS5 ─► Cloudflare D1 (SQLite)
       └── WebP Images & Raw Files            ──► Cloudflare R2
```

## Key Features (PRD v2.0)

- **Block & Hybrid Markdown Editor (FR-01):** Tiptap v2 with `/` slash commands, Markdown shortcuts, canonical `content_json` + portable `content_md` mirror, and **Dynamic Code Fence Escaping** (automatically wraps code containing ```` ``` ```` with 4+ backticks).
- **Shiki Code Blocks (FR-02):** Fine-grained highlighter eagerly loading 6 core grammars (`ts`, `js`, `sql`, `json`, `bash`, `python`) and lazily loading 15+ additional grammars on demand, with auto-detect, line numbers, word wrap, and Copy button.
- **Excel-Friendly Table Engine & Threshold Rule (FR-03):**
  - Open-source clipboard paste parser (`DOMPurify`-sanitized HTML + TSV fallback across Chrome, Firefox, Safari).
  - **≤ 50 rows:** Interactive Tiptap Table (preserves merged cells, add/remove rows & cols, header toggle, Copy Markdown, Download `.csv`).
  - **> 50 rows or `.xlsx`/`.csv` drop:** Automatically converted into a **60 FPS Virtualized Data Grid** (`@tanstack/react-table` + `@tanstack/react-virtual`).
- **Portability & Base64 Ban (FR-04):** Drag-and-drop `.md` import, Visual vs Raw Markdown toggle, single `.md` export, paginated `.zip` workspace backup (`/api/export/batch`), and mandatory client-side WebP compression (`OffscreenCanvas`) to Cloudflare R2 (with offline IndexedDB `pending_blobs` queue).
- **Organization, FTS5 Search & Micro-Versioning (FR-05):** Nested folders, pins, tags, Trash, `Ctrl+K` Command Palette with **FTS5 Query Sanitizer** (safe for `C++`, `foo-bar`, `array[0]`), and `note_revisions` (up to 10 automatic snapshots per note with one-click restore).
- **Local-First Monotonic Sync & Security (FR-06 & §7):**
  - Clock-skew-immune server `sync_seq` cursor (`GET /api/sync?cursor=...&limit=100`).
  - Multi-tab coordination via `BroadcastChannel`.
  - `{ redirect: 'manual' }` on all API fetches with graceful Session Expiry Banner.
  - Optimistic concurrency `409 Conflict` modal (*Pakai Versi Cloud*, *Pakai Versi Lokal*, *Simpan Keduanya / Conflict Copy*).
  - **Lock & Wipe Local Cache** button (`Dexie.delete`, `localStorage.clear`, `BroadcastChannel.close`, `/cdn-cgi/access/logout`).
  - **Weekly Cron GC (`0 3 * * 0`):** Purges D1 tombstones > 90 days old and unreferenced R2 objects > 30 days old.

## Local Development

1. Install dependencies:
   ```bash
   pnpm install
   ```
2. Create local dev environment file (never commit `.dev.vars`):
   ```bash
   cp .dev.vars.example .dev.vars
   ```
3. Apply the D1 SQLite schema migration locally:
   ```bash
   pnpm db:migrate:local
   ```
4. Start the unified Vite + Cloudflare Worker dev server:
   ```bash
   pnpm dev
   ```

## Production Deployment (Cloudflare)

1. Provision Cloudflare D1 database and R2 bucket:
   ```bash
   wrangler d1 create mynotes-db
   wrangler r2 bucket create mynotes-attachments
   ```
2. Update `database_id`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, and `OWNER_EMAIL` in `wrangler.jsonc`.
3. Configure a **Cloudflare Access** Self-Hosted Application protecting your domain (`Allow → Emails → your-email@example.com`, 30-day session).
4. Apply the D1 migration to production and deploy:
   ```bash
   pnpm db:migrate:remote
   pnpm deploy
   ```

## Scripts

- `pnpm dev` — Start Vite + Cloudflare Worker locally with Miniflare D1/R2
- `pnpm typecheck` — Run strict TypeScript checking
- `pnpm test` — Run Vitest test suite
- `pnpm build` — Build client SPA + Cloudflare Worker bundle
- `pnpm deploy` — Build and deploy to Cloudflare Workers
