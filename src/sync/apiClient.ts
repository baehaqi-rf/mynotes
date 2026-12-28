import type {
  AttachmentRecord,
  ConflictErrorPayload,
  ExportBatchResponse,
  FolderRecord,
  NoteRecord,
  NoteRevisionRecord,
  SearchResultItem,
  SyncDeltaResponse,
  WorkspaceResponse,
} from '@shared/types';

export class SessionExpiredError extends Error {
  constructor(message = 'Sesi Login Habis — Draft Aman di Lokal, Klik untuk Login Ulang') {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

export class ConflictError extends Error {
  public readonly serverNote: NoteRecord;

  constructor(payload: ConflictErrorPayload) {
    super(payload.message || '409 Conflict');
    this.name = 'ConflictError';
    this.serverNote = payload.server_note;
  }
}

export class ApiError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/**
 * Hardened fetch wrapper (PRD §3.6):
 * Always passes `{ redirect: 'manual' }` so Cloudflare Access 302 login redirects
 * surface cleanly as `opaqueredirect` instead of silently failing CORS or returning HTML.
 */
async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...init,
    redirect: 'manual',
    credentials: 'same-origin',
    headers: {
      ...(init.body && !(init.body instanceof FormData)
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...(init.headers || {}),
    },
  });

  // Detect Cloudflare Access session expiry (opaque redirect, 401, 403)
  if (
    response.type === 'opaqueredirect' ||
    response.status === 0 ||
    response.status === 401 ||
    response.status === 403
  ) {
    throw new SessionExpiredError();
  }

  if (response.status === 409) {
    const payload = (await response.json()) as ConflictErrorPayload;
    throw new ConflictError(payload);
  }

  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const errBody = (await response.json()) as { message?: string; error?: string };
      if (errBody.message) message = errBody.message;
      else if (errBody.error) message = errBody.error;
    } catch {
      // Ignore JSON parse error
    }
    throw new ApiError(response.status, message);
  }

  return (await response.json()) as T;
}

export const apiClient = {
  checkHealth(): Promise<{ ok: boolean; user_email: string; timestamp: number }> {
    return apiFetch<{ ok: boolean; user_email: string; timestamp: number }>('/api/health');
  },

  getWorkspace(): Promise<WorkspaceResponse> {
    return apiFetch<WorkspaceResponse>('/api/workspace');
  },

  syncDelta(cursor: number, limit = 100): Promise<SyncDeltaResponse> {
    return apiFetch<SyncDeltaResponse>(
      `/api/sync?cursor=${encodeURIComponent(String(cursor))}&limit=${limit}`,
    );
  },

  getNote(id: string): Promise<NoteRecord & { attachments: AttachmentRecord[] }> {
    return apiFetch<NoteRecord & { attachments: AttachmentRecord[] }>(
      `/api/notes/${encodeURIComponent(id)}`,
    );
  },

  createNote(payload: {
    id: string;
    folder_id: string | null;
    title: string;
    content_json: string;
    content_md: string;
    tags: string[];
    is_pinned: boolean;
  }): Promise<NoteRecord> {
    return apiFetch<NoteRecord>('/api/notes', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateNote(
    id: string,
    payload: {
      folder_id?: string | null;
      title?: string;
      content_json?: string;
      content_md?: string;
      tags?: string[];
      is_pinned?: boolean;
      version?: number;
      force?: boolean;
      restore?: boolean;
    },
  ): Promise<NoteRecord> {
    return apiFetch<NoteRecord>(`/api/notes/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  deleteNote(id: string, hard = false): Promise<NoteRecord | { deleted: true; id: string }> {
    const suffix = hard ? '?hard=true' : '';
    return apiFetch(`/api/notes/${encodeURIComponent(id)}${suffix}`, {
      method: 'DELETE',
    });
  },

  getRevisions(noteId: string): Promise<{ revisions: NoteRevisionRecord[] }> {
    return apiFetch<{ revisions: NoteRevisionRecord[] }>(
      `/api/notes/${encodeURIComponent(noteId)}/revisions`,
    );
  },

  createFolder(payload: {
    id: string;
    name: string;
    parent_id: string | null;
    sort_order: number;
  }): Promise<FolderRecord> {
    return apiFetch<FolderRecord>('/api/folders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateFolder(
    id: string,
    payload: { name?: string; parent_id?: string | null; sort_order?: number; restore?: boolean },
  ): Promise<FolderRecord> {
    return apiFetch<FolderRecord>(`/api/folders/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  deleteFolder(id: string, hard = false): Promise<FolderRecord | { deleted: true; id: string }> {
    const suffix = hard ? '?hard=true' : '';
    return apiFetch(`/api/folders/${encodeURIComponent(id)}${suffix}`, {
      method: 'DELETE',
    });
  },

  search(query: string): Promise<{ results: SearchResultItem[] }> {
    return apiFetch<{ results: SearchResultItem[] }>(
      `/api/search?q=${encodeURIComponent(query)}`,
    );
  },

  async uploadAttachment(
    noteId: string,
    file: Blob,
    fileName: string,
  ): Promise<AttachmentRecord & { url: string }> {
    const formData = new FormData();
    formData.append('note_id', noteId);
    formData.append('file', file, fileName);
    return apiFetch<AttachmentRecord & { url: string }>('/api/attachments', {
      method: 'POST',
      body: formData,
    });
  },

  getExportBatch(cursor: number, limit = 50): Promise<ExportBatchResponse> {
    return apiFetch<ExportBatchResponse>(
      `/api/export/batch?cursor=${encodeURIComponent(String(cursor))}&limit=${limit}`,
    );
  },
};
