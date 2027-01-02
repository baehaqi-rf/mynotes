import { describe, expect, it } from 'vitest';
import { createApp } from '../worker/index';
import type { Env } from '../worker/types';

interface FolderRow {
  id: string;
  name: string;
  parent_id: string | null;
  sort_order: number;
  sync_seq: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface NoteRow {
  id: string;
  folder_id: string | null;
  title: string;
  content_json: string;
  content_md: string;
  tags: string;
  is_pinned: number;
  version: number;
  sync_seq: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

function createInMemoryMcpEnv(overrides?: Partial<Env>) {
  const folders = new Map<string, FolderRow>();
  const notes = new Map<string, NoteRow>();
  const revisions: Array<{
    id: string;
    note_id: string;
    title: string;
    content_json: string;
    content_md: string;
    version: number;
    created_at: number;
  }> = [];
  const attachments: Array<{
    id: string;
    note_id: string;
    file_name: string;
    mime_type: string;
    size_bytes: number;
    r2_key: string;
    created_at: number;
  }> = [];
  const noteLinks: Array<{
    source_note_id: string;
    target_note_id: string | null;
    target_title: string;
    target_norm: string;
    alias: string | null;
    context_snippet: string;
    created_at: number;
  }> = [];
  const deletedR2Keys: string[] = [];
  let seq = 0;
  let lastChanges = 0;
  let forceNextUpdateConflict = false;
  let lastSeenQueries: string[] = [];

  const execSql = (sql: string, bound: unknown[]) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    lastSeenQueries.push(s);

    if (s.startsWith('UPDATE sync_counter SET current_seq = current_seq + 1')) {
      if (s.includes('changes() = 1') && lastChanges !== 1) {
        lastChanges = 0;
        return { results: [], changes: 0 };
      }
      seq++;
      lastChanges = 1;
      return { results: [], changes: 1 };
    }

    if (s.startsWith('SELECT id FROM folders WHERE id = ? AND deleted_at IS NULL')) {
      const f = folders.get(String(bound[0]));
      return { first: f && f.deleted_at === null ? { id: f.id } : null, results: [] };
    }

    if (s.startsWith('SELECT id FROM folders WHERE lower(name) = lower(?) AND deleted_at IS NULL')) {
      const target = String(bound[0]).toLowerCase();
      const found = Array.from(folders.values()).find(
        (f) => f.deleted_at === null && f.name.toLowerCase() === target,
      );
      return { first: found ? { id: found.id } : null, results: [] };
    }

    if (s.includes('FROM folders WHERE deleted_at IS NULL AND LOWER(TRIM(name)) = LOWER(TRIM(?))')) {
      const target = String(bound[0]).trim().toLowerCase();
      const parentId = bound[1] ?? null;
      const found = Array.from(folders.values()).find(
        (f) =>
          f.deleted_at === null &&
          f.name.trim().toLowerCase() === target &&
          (f.parent_id ?? null) === (parentId ?? null),
      );
      return { first: found ?? null, results: found ? [found] : [] };
    }

    if (s.startsWith('SELECT parent_id FROM folders WHERE id = ?')) {
      const f = folders.get(String(bound[0]));
      return { first: f ? { parent_id: f.parent_id } : null, results: [] };
    }

    if (s.startsWith('INSERT INTO folders')) {
      const [id, name, parent_id, sort_order, created_at, updated_at] = bound as [
        string,
        string,
        string | null,
        number,
        number,
        number,
      ];
      folders.set(id, {
        id,
        name,
        parent_id,
        sort_order,
        sync_seq: seq,
        created_at,
        updated_at,
        deleted_at: null,
      });
      lastChanges = 1;
      return { results: [], changes: 1 };
    }

    if (s.startsWith('SELECT * FROM folders WHERE id = ? AND deleted_at IS NULL')) {
      const f = folders.get(String(bound[0]));
      return { first: f && f.deleted_at === null ? f : null, results: f ? [f] : [] };
    }

    if (s.startsWith('SELECT * FROM folders WHERE id = ?')) {
      const f = folders.get(String(bound[0]));
      return { first: f ?? null, results: f ? [f] : [] };
    }

    if (s.startsWith('SELECT id, name, parent_id, sort_order, sync_seq, created_at, updated_at, deleted_at FROM folders WHERE deleted_at IS NULL')) {
      const rows = Array.from(folders.values()).filter((f) => f.deleted_at === null);
      return { results: rows };
    }

    if (
      s.startsWith('SELECT id FROM folders WHERE parent_id = ? AND deleted_at IS NULL') ||
      s.startsWith('SELECT id, name FROM folders WHERE parent_id = ? AND deleted_at IS NULL')
    ) {
      const rows = Array.from(folders.values())
        .filter((f) => f.parent_id === bound[0] && f.deleted_at === null)
        .map((f) => ({ id: f.id, name: f.name }));
      return { results: rows };
    }

    if (s.startsWith('SELECT id, name FROM folders WHERE parent_id IS NULL AND deleted_at IS NULL')) {
      const rows = Array.from(folders.values())
        .filter((f) => f.parent_id === null && f.deleted_at === null)
        .map((f) => ({ id: f.id, name: f.name }));
      return { results: rows };
    }

    if (s.startsWith('UPDATE folders SET name = ?, parent_id = ?, sort_order = ?')) {
      const [name, parent_id, sort_order, updated_at, id] = bound as [
        string,
        string | null,
        number,
        number,
        string,
      ];
      const f = folders.get(id);
      if (f) {
        f.name = name;
        f.parent_id = parent_id;
        f.sort_order = sort_order;
        f.updated_at = updated_at;
        f.sync_seq = seq;
      }
      lastChanges = f ? 1 : 0;
      return { results: [], changes: lastChanges };
    }

    if (s.startsWith('UPDATE folders SET name = ?, parent_id = ?, updated_at = ?')) {
      const [name, parent_id, updated_at, id] = bound as [string, string | null, number, string];
      const f = folders.get(id);
      if (f) {
        f.name = name;
        f.parent_id = parent_id;
        f.updated_at = updated_at;
        f.sync_seq = seq;
      }
      lastChanges = f ? 1 : 0;
      return { results: [], changes: lastChanges };
    }

    if (s.startsWith('UPDATE folders SET deleted_at = ?, updated_at = ?')) {
      const [deleted_at, updated_at, id] = bound as [number, number, string];
      const f = folders.get(id);
      if (f) {
        f.deleted_at = deleted_at;
        f.updated_at = updated_at;
        f.sync_seq = seq;
      }
      lastChanges = f ? 1 : 0;
      return { results: [], changes: lastChanges };
    }

    if (s.startsWith('UPDATE folders SET parent_id = ?, updated_at = ?')) {
      const [parent_id, updated_at, id] = bound as [string | null, number, string];
      const f = folders.get(id);
      if (f) {
        f.parent_id = parent_id;
        f.updated_at = updated_at;
        f.sync_seq = seq;
      }
      lastChanges = f ? 1 : 0;
      return { results: [], changes: lastChanges };
    }

    if (s.startsWith('INSERT INTO notes')) {
      if (s.includes("'{}'")) {
        const [id, folder_id, title, content_md, tags, is_pinned, created_at, updated_at] =
          bound as [string, string | null, string, string, string, number, number, number];
        notes.set(id, {
          id,
          folder_id,
          title,
          content_json: '{}',
          content_md,
          tags,
          is_pinned,
          version: 1,
          sync_seq: seq,
          created_at,
          updated_at,
          deleted_at: null,
        });
      } else {
        const [id, folder_id, title, content_json, content_md, tags, created_at, updated_at] =
          bound as [string, string | null, string, string, string, string, number, number];
        notes.set(id, {
          id,
          folder_id,
          title,
          content_json,
          content_md,
          tags,
          is_pinned: 0,
          version: 1,
          sync_seq: seq,
          created_at,
          updated_at,
          deleted_at: null,
        });
      }
      lastChanges = 1;
      return { results: [], changes: 1 };
    }

    if (s.startsWith('INSERT INTO note_revisions')) {
      const [id, note_id, title, ...rest] = bound;
      if (s.includes("'{}'")) {
        revisions.push({
          id: String(id),
          note_id: String(note_id),
          title: String(title),
          content_json: '{}',
          content_md: String(rest[0]),
          version: 1,
          created_at: Number(rest[1]),
        });
      } else {
        revisions.push({
          id: String(id),
          note_id: String(note_id),
          title: String(title),
          content_json: String(rest[0]),
          content_md: String(rest[1]),
          version: Number(rest[2]),
          created_at: Number(rest[3]),
        });
      }
      lastChanges = 1;
      return { results: [], changes: 1 };
    }

    if (s.startsWith('DELETE FROM note_revisions')) {
      return { results: [], changes: 0 };
    }

    if (s.startsWith('SELECT title, content_md, created_at FROM note_revisions WHERE note_id = ?')) {
      const list = revisions
        .filter((r) => r.note_id === bound[0])
        .sort((a, b) => b.created_at - a.created_at || b.version - a.version);
      return { first: list[0] ?? null, results: list };
    }

    if (s.startsWith('SELECT id, note_id, title, content_md, version, created_at FROM note_revisions WHERE note_id = ?')) {
      const list = revisions
        .filter((r) => r.note_id === bound[0])
        .sort((a, b) => b.created_at - a.created_at || b.version - a.version);
      return { results: list };
    }

    if (s.startsWith('DELETE FROM note_links WHERE source_note_id = ?')) {
      const sourceId = String(bound[0]);
      for (let i = noteLinks.length - 1; i >= 0; i--) {
        if (noteLinks[i].source_note_id === sourceId) noteLinks.splice(i, 1);
      }
      return { results: [], changes: 1 };
    }

    if (s.startsWith('INSERT INTO note_links')) {
      const [
        source_note_id,
        target_note_id,
        target_title,
        target_norm,
        alias,
        context_snippet,
        created_at,
      ] = bound as [string, string | null, string, string, string | null, string, number];
      noteLinks.push({
        source_note_id,
        target_note_id,
        target_title,
        target_norm,
        alias,
        context_snippet,
        created_at,
      });
      return { results: [], changes: 1 };
    }

    if (s.startsWith('UPDATE note_links SET target_note_id = NULL WHERE target_note_id = ?')) {
      const tid = String(bound[0]);
      for (const l of noteLinks) {
        if (l.target_note_id === tid) l.target_note_id = null;
      }
      return { results: [], changes: 1 };
    }

    if (s.startsWith('UPDATE note_links SET target_note_id = ?')) {
      const [tid, srcExclude, norm] = bound as [string, string, string];
      for (const l of noteLinks) {
        if (l.target_note_id === null && l.source_note_id !== srcExclude && l.target_norm === norm) {
          l.target_note_id = tid;
        }
      }
      return { results: [], changes: 1 };
    }

    if (s.startsWith('SELECT DISTINCT n.id, n.title, n.folder_id, n.content_json, n.content_md, n.version FROM note_links l')) {
      const [excludeId, targetId, oldNorm] = bound as [string, string, string];
      const matchingSourceIds = new Set(
        noteLinks
          .filter(
            (l) =>
              l.source_note_id !== excludeId &&
              (l.target_note_id === targetId ||
                (l.target_note_id === null && l.target_norm === oldNorm)),
          )
          .map((l) => l.source_note_id),
      );
      const rows = Array.from(matchingSourceIds)
        .map((sid) => notes.get(sid))
        .filter((n): n is NoteRow => Boolean(n && n.deleted_at === null))
        .map((n) => ({
          id: n.id,
          title: n.title,
          folder_id: n.folder_id,
          content_json: n.content_json,
          content_md: n.content_md,
          version: n.version,
        }));
      return { results: rows };
    }

    if (s.startsWith('UPDATE notes SET content_md = ?, content_json = ?, version = version + 1')) {
      const [content_md, content_json, updated_at, id] = bound as [string, string, number, string];
      const n = notes.get(id);
      if (n) {
        n.content_md = content_md;
        n.content_json = content_json;
        n.version += 1;
        n.sync_seq = seq;
        n.updated_at = updated_at;
      }
      lastChanges = n ? 1 : 0;
      return { results: [], changes: lastChanges };
    }

    if (s.startsWith('SELECT * FROM notes WHERE deleted_at IS NULL AND TRIM(title) = ?')) {
      const [title, preferFolderId] = bound as [string, string];
      const candidates = Array.from(notes.values())
        .filter((n) => n.deleted_at === null && n.title.trim() === title)
        .sort(
          (a, b) =>
            (b.folder_id === preferFolderId ? 1 : 0) -
              (a.folder_id === preferFolderId ? 1 : 0) || b.updated_at - a.updated_at,
        );
      return { first: candidates[0] ?? null, results: candidates };
    }

    if (s.startsWith('SELECT * FROM notes WHERE id = ?')) {
      const n = notes.get(String(bound[0]));
      return { first: n ?? null, results: n ? [n] : [] };
    }

    if (s.startsWith('SELECT id, title, folder_id FROM notes WHERE deleted_at IS NULL')) {
      return {
        results: Array.from(notes.values())
          .filter((n) => n.deleted_at === null)
          .map((n) => ({ id: n.id, title: n.title, folder_id: n.folder_id })),
      };
    }

    if (s.startsWith('SELECT id FROM notes WHERE folder_id = ?')) {
      const rows = Array.from(notes.values())
        .filter((n) => n.folder_id === bound[0])
        .map((n) => ({ id: n.id }));
      return { results: rows };
    }

    if (s.startsWith('SELECT id, folder_id FROM notes WHERE deleted_at IS NULL')) {
      const rows = Array.from(notes.values())
        .filter((n) => n.deleted_at === null)
        .map((n) => ({ id: n.id, folder_id: n.folder_id }));
      return { results: rows };
    }

    if (s.startsWith('SELECT folder_id FROM notes WHERE id = ?')) {
      const n = notes.get(String(bound[0]));
      return { first: n ? { folder_id: n.folder_id } : null, results: [] };
    }

    if (s.includes('SUBSTR(content_md, 1, 600) AS content_md') && s.includes('NOT EXISTS')) {
      const limit = Number(bound[0] ?? 30);
      const orphans = Array.from(notes.values())
        .filter((n) => {
          if (n.deleted_at !== null) return false;
          const norm = n.title.trim().toLowerCase();
          return !noteLinks.some(
            (l) =>
              l.source_note_id === n.id ||
              l.target_note_id === n.id ||
              (l.target_note_id === null && l.target_norm === norm),
          );
        })
        .sort((a, b) => b.updated_at - a.updated_at)
        .slice(0, limit)
        .map((n) => ({
          ...n,
          content_md: n.content_md.slice(0, 600),
        }));
      return { results: orphans };
    }

    if (s.startsWith('SELECT COUNT(*) AS total FROM notes n WHERE n.deleted_at IS NULL AND NOT EXISTS')) {
      const total = Array.from(notes.values()).filter((n) => {
        if (n.deleted_at !== null) return false;
        const norm = n.title.trim().toLowerCase();
        return !noteLinks.some(
          (l) =>
            l.source_note_id === n.id ||
            l.target_note_id === n.id ||
            (l.target_note_id === null && l.target_norm === norm),
        );
      }).length;
      return { results: [{ total }] };
    }

    if (s.includes("TRIM(title) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'")) {
      const limit = Number(bound[0] ?? 7);
      const rows = Array.from(notes.values())
        .filter((n) => n.deleted_at === null && /^\d{4}-\d{2}-\d{2}$/.test(n.title.trim()))
        .sort((a, b) => b.title.localeCompare(a.title))
        .slice(0, limit);
      return { results: rows };
    }

    if (
      s.startsWith(
        'SELECT id, folder_id, title, SUBSTR(content_md, 1, 600) AS content_md, tags, is_pinned, version, sync_seq, created_at, updated_at, deleted_at FROM notes',
      )
    ) {
      const onlyActive = s.includes('WHERE deleted_at IS NULL');
      const rows = Array.from(notes.values())
        .filter((n) => !onlyActive || n.deleted_at === null)
        .map((n) => ({ ...n, content_md: n.content_md.slice(0, 600) }));
      return { results: rows };
    }

    if (s.startsWith('SELECT id, folder_id, title, tags, is_pinned, updated_at, deleted_at FROM notes')) {
      return { results: Array.from(notes.values()) };
    }

    if (
      s.startsWith(
        'SELECT id, folder_id, title, content_md, tags, is_pinned, version, updated_at, created_at, deleted_at FROM notes WHERE deleted_at IS NULL',
      )
    ) {
      const rows = Array.from(notes.values())
        .filter((n) => n.deleted_at === null)
        .sort((a, b) => b.is_pinned - a.is_pinned || b.updated_at - a.updated_at)
        .slice(0, 200);
      return { results: rows };
    }

    if (s.startsWith('SELECT id, title, updated_at FROM notes WHERE deleted_at IS NULL')) {
      const rows = Array.from(notes.values())
        .filter((n) => n.deleted_at === null)
        .map((n) => ({ id: n.id, title: n.title, updated_at: n.updated_at }));
      return { results: rows };
    }

    if (s.startsWith('UPDATE notes SET folder_id = ?, title = ?, content_json = ?, content_md = ?')) {
      const [
        folder_id,
        title,
        content_json,
        content_md,
        tags,
        is_pinned,
        version,
        updated_at,
        id,
        expectedVersion,
      ] = bound as [
        string | null,
        string,
        string,
        string,
        string,
        number,
        number,
        number,
        string,
        number | undefined,
      ];
      const n = notes.get(id);
      if (forceNextUpdateConflict && n) {
        forceNextUpdateConflict = false;
        n.version += 1;
        n.content_md += '\nconcurrent edit';
        lastChanges = 0;
        return { results: [], changes: 0 };
      }
      if (!n || (s.includes('AND version = ?') && n.version !== expectedVersion)) {
        lastChanges = 0;
        return { results: [], changes: 0 };
      }
      n.folder_id = folder_id;
      n.title = title;
      n.content_json = content_json;
      n.content_md = content_md;
      n.tags = tags;
      n.is_pinned = is_pinned;
      n.version = version;
      n.updated_at = updated_at;
      n.sync_seq = seq + 1;
      lastChanges = 1;
      return { results: [], changes: 1 };
    }

    if (s.startsWith('UPDATE notes SET deleted_at = ?, updated_at = ?')) {
      const [deleted_at, updated_at, id] = bound as [number, number, string];
      const n = notes.get(id);
      if (n) {
        n.deleted_at = deleted_at;
        n.updated_at = updated_at;
        n.sync_seq = seq;
      }
      lastChanges = n ? 1 : 0;
      return { results: [], changes: lastChanges };
    }

    if (s.startsWith('UPDATE notes SET deleted_at = NULL, folder_id = ?, updated_at = ?')) {
      const [folder_id, updated_at, id] = bound as [string | null, number, string];
      const n = notes.get(id);
      if (n) {
        n.deleted_at = null;
        n.folder_id = folder_id;
        n.updated_at = updated_at;
        n.sync_seq = seq;
      }
      lastChanges = n ? 1 : 0;
      return { results: [], changes: lastChanges };
    }

    if (s.startsWith('UPDATE notes SET folder_id = NULL, updated_at = ?')) {
      const [updated_at, id] = bound as [number, string];
      const n = notes.get(id);
      if (n) {
        n.folder_id = null;
        n.updated_at = updated_at;
        n.sync_seq = seq;
      }
      lastChanges = n ? 1 : 0;
      return { results: [], changes: lastChanges };
    }

    if (s.startsWith('DELETE FROM notes WHERE id = ?')) {
      notes.delete(String(bound[0]));
      lastChanges = 1;
      return { results: [], changes: 1 };
    }

    if (s.startsWith('SELECT id, file_name, mime_type, size_bytes, r2_key, created_at FROM attachments WHERE note_id = ?')) {
      return { results: attachments.filter((a) => a.note_id === bound[0]) };
    }

    if (s.startsWith('SELECT r2_key FROM attachments WHERE note_id = ?')) {
      return {
        results: attachments
          .filter((a) => a.note_id === bound[0])
          .map((a) => ({ r2_key: a.r2_key })),
      };
    }

    return { first: null, results: [], changes: 0 };
  };

  const makeStmt = (sql: string, bound: unknown[] = []): D1PreparedStatement =>
    ({
      bind(...args: unknown[]) {
        return makeStmt(sql, args);
      },
      async first<T>() {
        const res = execSql(sql, bound);
        return (res.first ?? null) as T | null;
      },
      async all<T>() {
        const res = execSql(sql, bound);
        return {
          success: true,
          results: (res.results ?? []) as T[],
          meta: { changes: res.changes ?? 0 },
        };
      },
      async run() {
        const res = execSql(sql, bound);
        return { success: true, results: [], meta: { changes: res.changes ?? 0 } };
      },
    }) as unknown as D1PreparedStatement;

  const mockDb = {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(stmts: D1PreparedStatement[]) {
      const out = [];
      for (const stmt of stmts) {
        out.push(await stmt.all());
      }
      return out;
    },
  } as unknown as D1Database;

  const mockR2 = {
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      deletedR2Keys.push(...list);
    },
  } as unknown as R2Bucket;

  const env: Env = {
    DB: mockDb,
    R2_BUCKET: mockR2,
    MCP_API_KEY: 'test-mcp-secret-key-256bit',
    OWNER_EMAIL: 'owner@example.com',
    ...overrides,
  };

  return {
    env,
    folders,
    notes,
    revisions,
    noteLinks,
    attachments,
    deletedR2Keys,
    getSeenQueries: () => lastSeenQueries,
    triggerNextUpdateConflict: () => {
      forceNextUpdateConflict = true;
    },
  };
}

async function rpc(
  app: ReturnType<typeof createApp>,
  env: Env,
  body: unknown,
  headers: Record<string, string> = { Authorization: 'Bearer test-mcp-secret-key-256bit' },
) {
  return app.request(
    '/mcp',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    },
    env,
  );
}

describe('MyNotes Streamable HTTP MCP Server (/mcp)', () => {
  it('enforces fail-closed Bearer token authentication', async () => {
    const app = createApp();
    const { env } = createInMemoryMcpEnv();

    // Missing token -> 401
    const noAuth = await rpc(app, env, { jsonrpc: '2.0', id: 1, method: 'ping' }, {});
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get('WWW-Authenticate')).toContain('Bearer');

    // Wrong token -> 401
    const badAuth = await rpc(
      app,
      env,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { Authorization: 'Bearer wrong-token' },
    );
    expect(badAuth.status).toBe(401);

    // Missing server secret -> 503 fail closed
    const { env: unconfiguredEnv } = createInMemoryMcpEnv({ MCP_API_KEY: undefined });
    const unconfigured = await rpc(app, unconfiguredEnv, { jsonrpc: '2.0', id: 1, method: 'ping' }, {});
    expect(unconfigured.status).toBe(503);

    // Valid Bearer token -> 200
    const okBearer = await rpc(app, env, { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(okBearer.status).toBe(200);

    // Valid X-API-Key -> 200
    const okApiKey = await rpc(
      app,
      env,
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { 'X-API-Key': 'test-mcp-secret-key-256bit' },
    );
    expect(okApiKey.status).toBe(200);
  });

  it('handles initialize, notifications/initialized, tools/list, GET 405, and DELETE 204', async () => {
    const app = createApp();
    const { env } = createInMemoryMcpEnv();

    const initRes = await rpc(app, env, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      result: {
        protocolVersion: string;
        capabilities: { prompts?: { listChanged?: boolean } };
        serverInfo: { name: string };
        instructions?: string;
      };
    };
    expect(initJson.result.protocolVersion).toBe('2025-03-26');
    expect(initJson.result.capabilities.prompts).toEqual({ listChanged: false });
    expect(initJson.result.serverInfo.name).toBe('mynotes-mcp');
    expect(initJson.result.instructions).toContain('"skill"');
    expect(initJson.result.instructions).toContain('"prompt"');
    expect(initJson.result.instructions).toContain('YAML frontmatter');

    const notifRes = await rpc(app, env, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notifRes.status).toBe(202);

    const listRes = await rpc(app, env, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string; description?: string }> };
    };
    const names = listJson.result.tools.map((t) => t.name);
    const createNoteTool = listJson.result.tools.find((t) => t.name === 'create_note');
    expect(createNoteTool?.description).toContain('"skill"');
    expect(createNoteTool?.description).toContain('"prompt"');
    expect(createNoteTool?.description).toContain('YAML frontmatter');
    const updateNoteTool = listJson.result.tools.find((t) => t.name === 'update_note');
    expect(updateNoteTool?.description).toContain('YAML frontmatter');
    expect(names).toContain('list_notes');
    expect(names).toContain('create_note');
    expect(names).toContain('update_note');
    expect(names).toContain('append_to_note');
    expect(names).toContain('delete_note');
    expect(names).toContain('list_folders');
    expect(names).toContain('create_folder');
    expect(names).toContain('get_daily_note');
    expect(names).toContain('append_daily_note');
    expect(names).toContain('get_recent_daily_notes');
    expect(names).toContain('get_note_links');
    expect(names).toContain('get_knowledge_graph');
    expect(names).toContain('find_orphan_notes');
    expect(names.length).toBe(19);

    const getRes = await app.request(
      '/mcp',
      { method: 'GET', headers: { Authorization: 'Bearer test-mcp-secret-key-256bit' } },
      env,
    );
    expect(getRes.status).toBe(405);

    const delRes = await app.request(
      '/mcp',
      { method: 'DELETE', headers: { Authorization: 'Bearer test-mcp-secret-key-256bit' } },
      env,
    );
    expect(delRes.status).toBe(204);
  });

  it('performs full folder and note CRUD, append, soft-delete/restore, and resources/read', async () => {
    const app = createApp();
    const { env, notes, attachments, deletedR2Keys } = createInMemoryMcpEnv();

    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await rpc(app, env, {
        jsonrpc: '2.0',
        id: Math.random(),
        method: 'tools/call',
        params: { name, arguments: args },
      });
      const json = (await res.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      return {
        isError: Boolean(json.result.isError),
        rawText: json.result.content[0].text,
        data: json.result.isError ? null : JSON.parse(json.result.content[0].text),
      };
    };

    // 1. Create folder + subfolder & test cycle protection
    const f1 = await callTool('create_folder', { name: 'Projects' });
    expect(f1.isError).toBe(false);
    const rootFolderId = f1.data.folder.id as string;

    const f2 = await callTool('create_folder', { name: 'MCP', parent_id: rootFolderId });
    expect(f2.isError).toBe(false);
    const subFolderId = f2.data.folder.id as string;

    const cycleErr = await callTool('update_folder', {
      folder_id: rootFolderId,
      parent_id: subFolderId,
    });
    expect(cycleErr.isError).toBe(true);
    expect(cycleErr.rawText).toContain('descendants');

    // 2. Create note inside subfolder + verify base64 rejection
    const badNote = await callTool('create_note', {
      title: 'Bad',
      content_md: `![](data:image/png;base64,${'A'.repeat(120)})`,
    });
    expect(badNote.isError).toBe(true);

    const created = await callTool('create_note', {
      title: 'MCP Spec',
      content_md: '# Hello MCP\nInitial note.',
      folder_id: subFolderId,
      tags: ['mcp', 'ai'],
      is_pinned: true,
    });
    expect(created.isError).toBe(false);
    const noteId = created.data.note.id as string;

    // 3. List notes recursively from parent folder & read note
    const listed = await callTool('list_notes', { folder_id: rootFolderId });
    expect(listed.data.count).toBe(1);
    expect(listed.data.notes[0].folder_path).toBe('Projects / MCP');

    // Simulate rich content_json on the note, verify metadata-only update preserves it
    notes.get(noteId)!.content_json = '{"type":"doc","content":[{"type":"dataGrid"}]}';
    const metaUpdate = await callTool('update_note', {
      note_id: noteId,
      title: 'MCP Spec v2',
      expected_version: 1,
    });
    expect(metaUpdate.isError).toBe(false);
    expect(notes.get(noteId)!.content_json).toContain('dataGrid');
    expect(metaUpdate.data.note.version).toBe(2);

    // Version conflict fails cleanly
    const conflict = await callTool('update_note', {
      note_id: noteId,
      title: 'Stale',
      expected_version: 1,
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.rawText).toContain('Version conflict');

    // 4. Append Markdown resets content_json to '{}' so web UI renders new Markdown
    const appended = await callTool('append_to_note', {
      note_id: noteId,
      markdown: '## Added by Agent\n- Item 1',
    });
    expect(appended.isError).toBe(false);
    expect(notes.get(noteId)!.content_json).toBe('{}');
    expect(notes.get(noteId)!.content_md).toContain('Added by Agent');

    // 5. Read via MCP Resources
    const readRes = await rpc(app, env, {
      jsonrpc: '2.0',
      id: 99,
      method: 'resources/read',
      params: { uri: `mynotes://notes/${noteId}` },
    });
    const readJson = (await readRes.json()) as {
      result: { contents: Array<{ mimeType: string; text: string }> };
    };
    expect(readJson.result.contents[0].mimeType).toBe('text/markdown');
    expect(readJson.result.contents[0].text).toContain('title: "MCP Spec v2"');
    expect(readJson.result.contents[0].text).toContain('Added by Agent');

    // 6. Soft-delete, restore, and permanent delete (cleans R2 attachments)
    const softDel = await callTool('delete_note', { note_id: noteId });
    expect(softDel.data.deleted).toBe(true);
    expect(softDel.data.permanent).toBe(false);
    expect(notes.get(noteId)!.deleted_at).not.toBeNull();

    const restored = await callTool('restore_note', { note_id: noteId });
    expect(restored.data.restored).toBe(true);
    expect(notes.get(noteId)!.deleted_at).toBeNull();

    attachments.push({
      id: 'att-1',
      note_id: noteId,
      file_name: 'img.webp',
      mime_type: 'image/webp',
      size_bytes: 123,
      r2_key: `${noteId}/img.webp`,
      created_at: Date.now(),
    });
    const hardDel = await callTool('delete_note', { note_id: noteId, permanent: true });
    expect(hardDel.data.permanent).toBe(true);
    expect(notes.has(noteId)).toBe(false);
    expect(deletedR2Keys).toEqual([`${noteId}/img.webp`]);

    // 7. Delete parent folder reparents subfolder cleanly
    const delFolder = await callTool('delete_folder', { folder_id: rootFolderId });
    expect(delFolder.data.deleted).toBe(true);
    expect(delFolder.data.reparented_subfolders).toBe(1);
  });

  it('enforces notes:write scope on mutating tools and auto-creating get_daily_note', async () => {
    const { Hono } = await import('hono');
    const { handleMcpRequest } = await import('../worker/mcp/server');
    const { env } = createInMemoryMcpEnv();

    const scopedApp = new Hono<{ Bindings: Env; Variables: { userEmail: string; mcpScopes?: string[] } }>();
    scopedApp.use('/mcp', async (c, next) => {
      c.set('userEmail', 'owner@example.com');
      c.set('mcpScopes', ['notes:read']);
      await next();
    });
    scopedApp.all('/mcp', handleMcpRequest);

    const callScoped = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await scopedApp.request(
        '/mcp',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        },
        env,
      );
      const json = (await res.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      return { isError: Boolean(json.result.isError), text: json.result.content[0].text };
    };

    // Read-only tools succeed
    expect((await callScoped('list_notes')).isError).toBe(false);
    expect((await callScoped('get_daily_note', { auto_create: false })).isError).toBe(false);

    // Mutating tools & auto-creating get_daily_note are blocked
    for (const toolName of [
      'create_note',
      'update_note',
      'append_to_note',
      'delete_note',
      'restore_note',
      'create_folder',
      'update_folder',
      'delete_folder',
      'append_daily_note',
    ]) {
      const res = await callScoped(toolName, {});
      expect(res.isError).toBe(true);
      expect(res.text).toBe('Insufficient scope: notes:write required');
    }
    const autoDaily = await callScoped('get_daily_note', { auto_create: true });
    expect(autoDaily.isError).toBe(true);
    expect(autoDaily.text).toBe('Insufficient scope: notes:write required');
  });

  it('preserves rich content_json on unchanged content_md, retries append conflicts, validates explicit folders, and resyncs links on restore', async () => {
    const app = createApp();
    const { env, notes, noteLinks, triggerNextUpdateConflict } = createInMemoryMcpEnv();

    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await rpc(app, env, {
        jsonrpc: '2.0',
        id: Math.random(),
        method: 'tools/call',
        params: { name, arguments: args },
      });
      const json = (await res.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      return {
        isError: Boolean(json.result.isError),
        rawText: json.result.content[0].text,
        data: json.result.isError ? null : JSON.parse(json.result.content[0].text),
      };
    };

    // Invalid explicit folder returns explicit toolError
    const badCreate = await callTool('create_note', { title: 'Oops', folder_id: 'does-not-exist' });
    expect(badCreate.isError).toBe(true);
    expect(badCreate.rawText).toContain('Folder not found');

    const badFolder = await callTool('create_folder', { name: 'Sub', parent_id: 'no-parent' });
    expect(badFolder.isError).toBe(true);
    expect(badFolder.rawText).toContain('Parent folder not found');

    const folderRes = await callTool('create_folder', { name: 'Workspace' });
    const folderId = folderRes.data.folder.id as string;

    const noteA = await callTool('create_note', {
      title: 'Note A',
      content_md: 'See [[Note B]]',
      folder_id: folderId,
    });
    const noteAId = noteA.data.note.id as string;

    // P0-7: Sending identical content_md must NOT wipe rich content_json
    notes.get(noteAId)!.content_json = '{"type":"doc","content":[{"type":"dataGrid"}]}';
    const noopMd = await callTool('update_note', {
      note_id: noteAId,
      content_md: 'See [[Note B]]',
      title: 'Note A Renamed',
    });
    expect(noopMd.isError).toBe(false);
    expect(notes.get(noteAId)!.content_json).toContain('dataGrid');

    // P1-4: append_to_note retries on concurrent version conflict
    triggerNextUpdateConflict();
    const appendRes = await callTool('append_to_note', {
      note_id: noteAId,
      markdown: 'Appended line',
    });
    expect(appendRes.isError).toBe(false);
    expect(notes.get(noteAId)!.content_md).toContain('concurrent edit');
    expect(notes.get(noteAId)!.content_md).toContain('Appended line');

    // P1-5 & P2-9: Delete note + folder, then restore_note clears deleted folder_id and re-syncs note_links
    await callTool('delete_note', { note_id: noteAId });
    expect(noteLinks.filter((l) => l.source_note_id === noteAId).length).toBe(0);
    await callTool('delete_folder', { folder_id: folderId });
    // Simulate note still pointing at deleted folder before restore
    notes.get(noteAId)!.folder_id = folderId;

    const restored = await callTool('restore_note', { note_id: noteAId });
    expect(restored.isError).toBe(false);
    expect(restored.data.folder_id).toBeNull();
    expect(noteLinks.some((l) => l.source_note_id === noteAId && l.target_norm === 'note b')).toBe(
      true,
    );
  });

  it('uses exact GLOB for get_recent_daily_notes, SQL NOT EXISTS for find_orphan_notes, O(F+N) list_folders, and safe JSON-RPC batch/URI handling', async () => {
    const app = createApp();
    const { env, getSeenQueries } = createInMemoryMcpEnv();

    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await rpc(app, env, {
        jsonrpc: '2.0',
        id: Math.random(),
        method: 'tools/call',
        params: { name, arguments: args },
      });
      const json = (await res.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };
      return {
        isError: Boolean(json.result.isError),
        data: json.result.isError ? null : JSON.parse(json.result.content[0].text),
      };
    };

    const parent = await callTool('create_folder', { name: 'Root' });
    const child = await callTool('create_folder', { name: 'Child', parent_id: parent.data.folder.id });
    await callTool('create_note', { title: '2026-12-28', content_md: 'Daily', folder_id: child.data.folder.id });
    await callTool('create_note', { title: '2026-12-28 Notes', content_md: 'Not daily', folder_id: child.data.folder.id });

    const listFoldersRes = await callTool('list_folders');
    const rootEntry = listFoldersRes.data.folders.find((f: { id: string }) => f.id === parent.data.folder.id);
    expect(rootEntry.direct_note_count).toBe(0);
    expect(rootEntry.total_note_count).toBe(2);

    const dailyRes = await callTool('get_recent_daily_notes', { days: 7 });
    expect(dailyRes.data.count).toBe(1);
    expect(dailyRes.data.daily_notes[0].date).toBe('2026-12-28');

    const orphansRes = await callTool('find_orphan_notes', { limit: 10 });
    expect(orphansRes.data.total_orphans).toBe(2);
    expect(getSeenQueries().some((q) => q.includes('NOT EXISTS'))).toBe(true);

    // P2-7: Batch cap > 20 rejected
    const tooLargeBatch = Array.from({ length: 21 }, (_, i) => ({
      jsonrpc: '2.0',
      id: i,
      method: 'ping',
    }));
    const capRes = await rpc(app, env, tooLargeBatch);
    expect(capRes.status).toBe(400);
    const capJson = (await capRes.json()) as { error: { code: number } };
    expect(capJson.error.code).toBe(-32600);

    // Null / primitive batch entries return -32600 without crashing valid entries
    const mixedBatch = await rpc(app, env, [null, 'bad', { jsonrpc: '2.0', id: 7, method: 'ping' }]);
    expect(mixedBatch.status).toBe(200);
    const mixedJson = (await mixedBatch.json()) as Array<{ error?: { code: number }; result?: unknown }>;
    expect(mixedJson[0].error?.code).toBe(-32600);
    expect(mixedJson[1].error?.code).toBe(-32600);
    expect(mixedJson[2].result).toEqual({});

    // Malformed URI encoding returns clean error instead of crashing
    const badUriRes = await rpc(app, env, {
      jsonrpc: '2.0',
      id: 42,
      method: 'resources/read',
      params: { uri: 'mynotes://notes/%E0%A4%A' },
    });
    const badUriJson = (await badUriRes.json()) as { error: { message: string } };
    expect(badUriJson.error.message).toBe('Invalid resource URI encoding');
  });

  it('propagates rename only to matching note/folder prefix without clobbering duplicate titles in other folders', async () => {
    const { propagateNoteRenameLinks } = await import('../worker/utils/noteLinks');
    const { env, folders, notes, noteLinks } = createInMemoryMcpEnv();

    folders.set('f-proj', {
      id: 'f-proj',
      name: 'Projects',
      parent_id: null,
      sort_order: 0,
      sync_seq: 1,
      created_at: 1,
      updated_at: 1,
      deleted_at: null,
    });
    folders.set('f-area', {
      id: 'f-area',
      name: 'Areas',
      parent_id: null,
      sort_order: 1,
      sync_seq: 2,
      created_at: 1,
      updated_at: 1,
      deleted_at: null,
    });

    notes.set('n-proj-ov', {
      id: 'n-proj-ov',
      folder_id: 'f-proj',
      title: 'Overview',
      content_json: '{}',
      content_md: 'Project overview',
      tags: '[]',
      is_pinned: 0,
      version: 1,
      sync_seq: 3,
      created_at: 1,
      updated_at: 1,
      deleted_at: null,
    });
    notes.set('n-area-ov', {
      id: 'n-area-ov',
      folder_id: 'f-area',
      title: 'Overview',
      content_json: '{}',
      content_md: 'Area overview',
      tags: '[]',
      is_pinned: 0,
      version: 1,
      sync_seq: 4,
      created_at: 1,
      updated_at: 1,
      deleted_at: null,
    });
    notes.set('n-ref-proj', {
      id: 'n-ref-proj',
      folder_id: null,
      title: 'Ref Project',
      content_json: '{}',
      content_md: 'Check [[Projects/Overview]] here',
      tags: '[]',
      is_pinned: 0,
      version: 1,
      sync_seq: 5,
      created_at: 1,
      updated_at: 1,
      deleted_at: null,
    });
    notes.set('n-ref-area', {
      id: 'n-ref-area',
      folder_id: null,
      title: 'Ref Area',
      content_json: '{}',
      content_md: 'Check [[Areas/Overview]] here',
      tags: '[]',
      is_pinned: 0,
      version: 1,
      sync_seq: 6,
      created_at: 1,
      updated_at: 1,
      deleted_at: null,
    });

    noteLinks.push(
      {
        source_note_id: 'n-ref-proj',
        target_note_id: 'n-proj-ov',
        target_title: 'Projects/Overview',
        target_norm: 'projects/overview',
        alias: null,
        context_snippet: 'Check [[Projects/Overview]] here',
        created_at: 1,
      },
      {
        source_note_id: 'n-ref-area',
        target_note_id: 'n-area-ov',
        target_title: 'Areas/Overview',
        target_norm: 'areas/overview',
        alias: null,
        context_snippet: 'Check [[Areas/Overview]] here',
        created_at: 1,
      },
    );

    const updatedCount = await propagateNoteRenameLinks(
      env.DB,
      'n-proj-ov',
      'Overview',
      'Project Summary',
      'Projects',
    );
    expect(updatedCount).toBe(1);
    expect(notes.get('n-ref-proj')!.content_md).toBe('Check [[Projects/Project Summary]] here');
    // Unrelated Areas/Overview note must remain untouched
    expect(notes.get('n-ref-area')!.content_md).toBe('Check [[Areas/Overview]] here');
    // note_links must preserve folder prefix and not create duplicates
    const projLinks = noteLinks.filter((l) => l.source_note_id === 'n-ref-proj');
    expect(projLinks.length).toBe(1);
    expect(projLinks[0].target_title).toBe('Projects/Project Summary');
  });

  it('exposes #skill/#prompt notes and Skills/Prompts folder notes via MCP prompts/list and prompts/get with notes:read scope check', async () => {
    const app = createApp();
    const { env, folders, notes } = createInMemoryMcpEnv();

    folders.set('f-skills', {
      id: 'f-skills',
      name: 'AI Skills',
      parent_id: null,
      sort_order: 0,
      sync_seq: 1,
      created_at: 1,
      updated_at: 1,
      deleted_at: null,
    });
    folders.set('f-prompts', {
      id: 'f-prompts',
      name: 'Prompts',
      parent_id: null,
      sort_order: 1,
      sync_seq: 2,
      created_at: 1,
      updated_at: 1,
      deleted_at: null,
    });

    notes.set('n-skill-1', {
      id: 'n-skill-1',
      folder_id: 'f-skills',
      title: 'PRD Writer SKILL',
      content_json: '{}',
      content_md: [
        '---',
        'name: prd-writer',
        'description: Draft concise PRDs with flowcharts',
        '---',
        '',
        'Write a PRD for {{feature}} targeting {{audience}}.',
      ].join('\n'),
      tags: '["skill"]',
      is_pinned: 1,
      version: 1,
      sync_seq: 3,
      created_at: 1,
      updated_at: 100,
      deleted_at: null,
    });

    notes.set('n-prompt-1', {
      id: 'n-prompt-1',
      folder_id: 'f-prompts',
      title: 'Prompt: Bug Triage',
      content_json: '{}',
      content_md: 'Investigate {{error_msg}} inside {{module}}.',
      tags: '[]',
      is_pinned: 0,
      version: 1,
      sync_seq: 4,
      created_at: 1,
      updated_at: 90,
      deleted_at: null,
    });

    notes.set('n-tag-prompt', {
      id: 'n-tag-prompt',
      folder_id: null,
      title: 'Code Review Checklist',
      content_json: '{}',
      content_md: 'Review {{repo}} for security issues.',
      tags: '["prompt"]',
      is_pinned: 0,
      version: 1,
      sync_seq: 5,
      created_at: 1,
      updated_at: 80,
      deleted_at: null,
    });

    notes.set('n-regular', {
      id: 'n-regular',
      folder_id: null,
      title: 'Grocery List',
      content_json: '{}',
      content_md: 'Milk, coffee, eggs',
      tags: '["personal"]',
      is_pinned: 0,
      version: 1,
      sync_seq: 6,
      created_at: 1,
      updated_at: 200,
      deleted_at: null,
    });

    notes.set('n-trashed-skill', {
      id: 'n-trashed-skill',
      folder_id: 'f-skills',
      title: 'Deleted Skill',
      content_json: '{}',
      content_md: 'Should not appear',
      tags: '["skill"]',
      is_pinned: 0,
      version: 1,
      sync_seq: 7,
      created_at: 1,
      updated_at: 300,
      deleted_at: 300,
    });

    const listRes = await rpc(app, env, { jsonrpc: '2.0', id: 10, method: 'prompts/list' });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: {
        prompts: Array<{
          name: string;
          title: string;
          description: string;
          arguments?: Array<{ name: string; required: boolean }>;
        }>;
      };
    };
    const promptNames = listJson.result.prompts.map((p) => p.name);
    expect(promptNames).toEqual([
      'skill/prd-writer',
      'prompt/bug-triage',
      'prompt/code-review-checklist',
    ]);
    expect(listJson.result.prompts[0].description).toBe('Draft concise PRDs with flowcharts');
    expect(listJson.result.prompts[0].arguments?.map((a) => a.name)).toEqual([
      'feature',
      'audience',
    ]);

    // prompts/get resolves by slug and substitutes {{var}} placeholders
    const getBySlug = await rpc(app, env, {
      jsonrpc: '2.0',
      id: 11,
      method: 'prompts/get',
      params: {
        name: 'skill/prd-writer',
        arguments: { feature: 'Osmium Graph', audience: 'power users' },
      },
    });
    const slugJson = (await getBySlug.json()) as {
      result: {
        description: string;
        messages: Array<{ role: string; content: { type: string; text: string } }>;
      };
    };
    expect(slugJson.result.description).toBe('Draft concise PRDs with flowcharts');
    expect(slugJson.result.messages[0].role).toBe('user');
    expect(slugJson.result.messages[0].content.text).toBe(
      '# PRD Writer SKILL\n\nWrite a PRD for Osmium Graph targeting power users.',
    );

    // prompts/get also resolves by note ID and note title
    const getById = await rpc(app, env, {
      jsonrpc: '2.0',
      id: 12,
      method: 'prompts/get',
      params: { name: 'n-prompt-1', arguments: { error_msg: '403', module: 'oauth' } },
    });
    const idJson = (await getById.json()) as {
      result: { messages: Array<{ content: { text: string } }> };
    };
    expect(idJson.result.messages[0].content.text).toContain('Investigate 403 inside oauth.');

    const getByTitle = await rpc(app, env, {
      jsonrpc: '2.0',
      id: 13,
      method: 'prompts/get',
      params: { name: 'Code Review Checklist', arguments: { repo: 'mynotes' } },
    });
    const titleJson = (await getByTitle.json()) as {
      result: { messages: Array<{ content: { text: string } }> };
    };
    expect(titleJson.result.messages[0].content.text).toContain(
      'Review mynotes for security issues.',
    );

    // Unknown prompt returns clean error
    const missing = await rpc(app, env, {
      jsonrpc: '2.0',
      id: 14,
      method: 'prompts/get',
      params: { name: 'skill/does-not-exist' },
    });
    const missingJson = (await missing.json()) as { error: { message: string } };
    expect(missingJson.error.message).toBe('Prompt not found: skill/does-not-exist');

    // Scope enforcement: write-only token must be rejected with -32003
    const { Hono } = await import('hono');
    const { handleMcpRequest } = await import('../worker/mcp/server');
    const writeOnlyApp = new Hono<{
      Bindings: Env;
      Variables: { userEmail: string; mcpScopes?: string[] };
    }>();
    writeOnlyApp.use('/mcp', async (c, next) => {
      c.set('userEmail', 'owner@example.com');
      c.set('mcpScopes', ['notes:write']);
      await next();
    });
    writeOnlyApp.all('/mcp', handleMcpRequest);

    for (const req of [
      { jsonrpc: '2.0', id: 20, method: 'prompts/list' },
      { jsonrpc: '2.0', id: 21, method: 'prompts/get', params: { name: 'skill/prd-writer' } },
    ]) {
      const denied = await writeOnlyApp.request(
        '/mcp',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req),
        },
        env,
      );
      const deniedJson = (await denied.json()) as { error: { code: number; message: string } };
      expect(deniedJson.error.code).toBe(-32003);
      expect(deniedJson.error.message).toBe('Insufficient scope: notes:read required');
    }
  });
});
