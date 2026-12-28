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
  const deletedR2Keys: string[] = [];
  let seq = 0;

  const execSql = (sql: string, bound: unknown[]) => {
    const s = sql.replace(/\s+/g, ' ').trim();

    if (s.startsWith('UPDATE sync_counter SET current_seq = current_seq + 1')) {
      seq++;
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

    if (s.startsWith('SELECT id FROM folders WHERE parent_id = ? AND deleted_at IS NULL')) {
      const rows = Array.from(folders.values())
        .filter((f) => f.parent_id === bound[0] && f.deleted_at === null)
        .map((f) => ({ id: f.id }));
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
      return { results: [], changes: 1 };
    }

    if (s.startsWith('UPDATE folders SET deleted_at = ?, updated_at = ?')) {
      const [deleted_at, updated_at, id] = bound as [number, number, string];
      const f = folders.get(id);
      if (f) {
        f.deleted_at = deleted_at;
        f.updated_at = updated_at;
        f.sync_seq = seq;
      }
      return { results: [], changes: 1 };
    }

    if (s.startsWith('UPDATE folders SET parent_id = ?, updated_at = ?')) {
      const [parent_id, updated_at, id] = bound as [string | null, number, string];
      const f = folders.get(id);
      if (f) {
        f.parent_id = parent_id;
        f.updated_at = updated_at;
        f.sync_seq = seq;
      }
      return { results: [], changes: 1 };
    }

    if (s.startsWith('INSERT INTO notes')) {
      const [id, folder_id, title, content_md, tags, is_pinned, created_at, updated_at] = bound as [
        string,
        string | null,
        string,
        string,
        string,
        number,
        number,
        number,
      ];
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
      return { results: [], changes: 1 };
    }

    if (s.startsWith('DELETE FROM note_revisions')) {
      return { results: [], changes: 0 };
    }

    if (s.startsWith('SELECT title, content_md, created_at FROM note_revisions WHERE note_id = ?')) {
      const list = revisions
        .filter((r) => r.note_id === bound[0])
        .sort((a, b) => b.created_at - a.created_at);
      return { first: list[0] ?? null, results: list };
    }

    if (s.startsWith('SELECT id, note_id, title, content_md, version, created_at FROM note_revisions WHERE note_id = ?')) {
      const list = revisions
        .filter((r) => r.note_id === bound[0])
        .sort((a, b) => b.created_at - a.created_at);
      return { results: list };
    }

    if (s.startsWith('SELECT * FROM notes WHERE id = ?')) {
      const n = notes.get(String(bound[0]));
      return { first: n ?? null, results: n ? [n] : [] };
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

    if (s.startsWith('SELECT id, folder_id, title, content_md, tags, is_pinned, version, sync_seq, created_at, updated_at, deleted_at FROM notes')) {
      const onlyActive = s.includes('WHERE deleted_at IS NULL');
      const rows = Array.from(notes.values()).filter((n) => !onlyActive || n.deleted_at === null);
      return { results: rows };
    }

    if (s.startsWith('SELECT id, folder_id, title, tags, is_pinned, updated_at, deleted_at FROM notes')) {
      return { results: Array.from(notes.values()) };
    }

    if (s.startsWith('SELECT id, title, updated_at FROM notes WHERE deleted_at IS NULL')) {
      const rows = Array.from(notes.values())
        .filter((n) => n.deleted_at === null)
        .map((n) => ({ id: n.id, title: n.title, updated_at: n.updated_at }));
      return { results: rows };
    }

    if (s.startsWith('UPDATE notes SET folder_id = ?, title = ?, content_json = ?, content_md = ?')) {
      const [folder_id, title, content_json, content_md, tags, is_pinned, version, updated_at, id] =
        bound as [string | null, string, string, string, string, number, number, number, string];
      const n = notes.get(id);
      if (n) {
        n.folder_id = folder_id;
        n.title = title;
        n.content_json = content_json;
        n.content_md = content_md;
        n.tags = tags;
        n.is_pinned = is_pinned;
        n.version = version;
        n.updated_at = updated_at;
        n.sync_seq = seq;
      }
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
      return { results: [], changes: 1 };
    }

    if (s.startsWith('UPDATE notes SET deleted_at = NULL, updated_at = ?')) {
      const [updated_at, id] = bound as [number, string];
      const n = notes.get(id);
      if (n) {
        n.deleted_at = null;
        n.updated_at = updated_at;
        n.sync_seq = seq;
      }
      return { results: [], changes: 1 };
    }

    if (s.startsWith('UPDATE notes SET folder_id = NULL, updated_at = ?')) {
      const [updated_at, id] = bound as [number, string];
      const n = notes.get(id);
      if (n) {
        n.folder_id = null;
        n.updated_at = updated_at;
        n.sync_seq = seq;
      }
      return { results: [], changes: 1 };
    }

    if (s.startsWith('DELETE FROM notes WHERE id = ?')) {
      notes.delete(String(bound[0]));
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

  return { env, folders, notes, attachments, deletedR2Keys };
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
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    expect(initJson.result.protocolVersion).toBe('2025-03-26');
    expect(initJson.result.serverInfo.name).toBe('mynotes-mcp');

    const notifRes = await rpc(app, env, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notifRes.status).toBe(202);

    const listRes = await rpc(app, env, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    const names = listJson.result.tools.map((t) => t.name);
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
});
