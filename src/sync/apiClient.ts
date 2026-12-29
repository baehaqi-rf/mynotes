import { encodeTransportPayload } from '@shared/payloadCodec';
import type {
  AttachmentRecord,
  ConflictErrorPayload,
  ExportBatchResponse,
  FolderRecord,
  KnowledgeGraphResponse,
  NoteLinksResponse,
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

const DEFAULT_FETCH_TIMEOUT_MS = 25_000;
const HEALTH_PROBE_TIMEOUT_MS = 8_000;

function createTimeoutSignal(timeoutMs: number, callerSignal?: AbortSignal | null): AbortSignal {
  const timeoutSignal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;

  if (callerSignal && timeoutSignal) {
    if (typeof AbortSignal.any === 'function') {
      return AbortSignal.any([callerSignal, timeoutSignal]);
    }
    return callerSignal;
  }

  if (callerSignal) return callerSignal;
  if (timeoutSignal) return timeoutSignal;

  const controller = new AbortController();
  setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs);
  return controller.signal;
}

function isJsonContentType(response: Response): boolean {
  const contentType = response.headers?.get('content-type') || '';
  return contentType.toLowerCase().includes('application/json');
}

/**
 * Verifies whether the user's Cloudflare Access session is genuinely expired by probing
 * the lightweight `/api/health` endpoint. Prevents corporate proxies / WAF 403/302 blocks
 * on large write requests from falsely locking the app into an infinite "Login Ulang" loop.
 */
async function probeSessionStatus(): Promise<'alive' | 'expired' | 'network_error'> {
  try {
    const probe = await fetch('/api/health', {
      method: 'GET',
      redirect: 'manual',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: createTimeoutSignal(HEALTH_PROBE_TIMEOUT_MS),
    });

    if (
      probe.type === 'opaqueredirect' ||
      probe.status === 0 ||
      probe.status === 401 ||
      probe.status === 403
    ) {
      return 'expired';
    }

    if (!probe.ok) {
      return 'network_error';
    }

    if (!isJsonContentType(probe)) {
      return 'expired';
    }

    const data = (await probe.json()) as { ok?: boolean };
    return data?.ok === true ? 'alive' : 'expired';
  } catch {
    return 'network_error';
  }
}

/**
 * Hardened fetch wrapper (PRD §3.6):
 * Always passes `{ redirect: 'manual' }` so Cloudflare Access 302 login redirects
 * surface cleanly as `opaqueredirect` instead of silently failing CORS or returning HTML.
 */
async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method || 'GET').toUpperCase();
  const isMutating =
    method === 'POST' || method === 'PUT' || method === 'DELETE' || method === 'PATCH';
  const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData;

  const response = await fetch(url, {
    ...init,
    signal: createTimeoutSignal(DEFAULT_FETCH_TIMEOUT_MS, init.signal),
    redirect: 'manual',
    credentials: 'same-origin',
    headers: {
      ...((isMutating || init.body) && !isFormData
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...(init.headers || {}),
    },
  });

  // Detect potential Cloudflare Access session expiry (opaque redirect, 401, 403)
  if (
    response.type === 'opaqueredirect' ||
    response.status === 0 ||
    response.status === 401 ||
    response.status === 403
  ) {
    if (url === '/api/health') {
      throw new SessionExpiredError();
    }

    const sessionStatus = await probeSessionStatus();
    if (sessionStatus === 'expired') {
      throw new SessionExpiredError();
    }
    if (sessionStatus === 'network_error') {
      throw new TypeError('Koneksi terputus saat memverifikasi sesi');
    }

    // Session is confirmed alive — the rejection came from an upstream proxy/WAF or endpoint policy
    let serverMessage = '';
    if ((response.status === 401 || response.status === 403) && isJsonContentType(response)) {
      try {
        const errBody = (await response.json()) as { message?: string; error?: string };
        serverMessage = errBody.message || errBody.error || '';
      } catch {
        // Ignore malformed JSON error body
      }
    }

    const shortPath = url.split('?')[0];
    if (response.type === 'opaqueredirect' || response.status === 0) {
      throw new ApiError(
        403,
        `Request ${method} ${shortPath} diblokir/dialihkan oleh proxy jaringan (sesi login masih aktif).`,
      );
    }

    throw new ApiError(
      response.status,
      serverMessage ||
        `Request ditolak jaringan/proxy (HTTP ${response.status} · ${method} ${shortPath}) — sesi login masih aktif.`,
    );
  }

  if (response.status === 409) {
    if (!isJsonContentType(response)) {
      throw new ApiError(409, 'Konflik sinkronisasi (server mengembalikan respons non-JSON).');
    }
    const payload = (await response.json()) as ConflictErrorPayload;
    throw new ConflictError(payload);
  }

  if (response.status === 413) {
    let message =
      'Catatan terlalu besar untuk disimpan ke server (batas ukuran D1). Coba pecah menjadi beberapa catatan.';
    if (isJsonContentType(response)) {
      try {
        const errBody = (await response.json()) as { message?: string };
        if (errBody.message) message = errBody.message;
      } catch {
        // Keep default message
      }
    }
    throw new ApiError(413, message);
  }

  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    if (isJsonContentType(response)) {
      try {
        const errBody = (await response.json()) as { message?: string; error?: string };
        if (errBody.message) message = errBody.message;
        else if (errBody.error) message = errBody.error;
      } catch {
        // Ignore JSON parse error
      }
    }
    throw new ApiError(response.status, message);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  if (!isJsonContentType(response)) {
    if (url === '/api/health') {
      throw new SessionExpiredError();
    }
    const sessionStatus = await probeSessionStatus();
    if (sessionStatus === 'expired') {
      throw new SessionExpiredError();
    }
    if (sessionStatus === 'network_error') {
      throw new TypeError('Koneksi terputus saat memverifikasi sesi');
    }
    throw new ApiError(
      response.status,
      'Server mengembalikan respons non-JSON (kemungkinan halaman proxy/WAF) — sesi login masih aktif.',
    );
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

  async createNote(payload: {
    id: string;
    folder_id: string | null;
    title: string;
    content_json: string;
    content_md: string;
    tags: string[];
    is_pinned: boolean;
  }): Promise<NoteRecord> {
    const encoded = await encodeTransportPayload(payload);
    return apiFetch<NoteRecord>('/api/notes', {
      method: 'POST',
      body: JSON.stringify(encoded),
    });
  },

  async updateNote(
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
  ): Promise<NoteRecord & { propagated_count?: number }> {
    const encoded = await encodeTransportPayload(payload);
    return apiFetch<NoteRecord & { propagated_count?: number }>(
      `/api/notes/${encodeURIComponent(id)}/update`,
      {
        method: 'POST',
        body: JSON.stringify(encoded),
      },
    );
  },

  deleteNote(id: string, hard = false): Promise<NoteRecord | { deleted: true; id: string }> {
    return apiFetch(`/api/notes/${encodeURIComponent(id)}/delete`, {
      method: 'POST',
      body: JSON.stringify({ hard }),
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
    return apiFetch<FolderRecord>(`/api/folders/${encodeURIComponent(id)}/update`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  deleteFolder(id: string, hard = false): Promise<FolderRecord | { deleted: true; id: string }> {
    return apiFetch(`/api/folders/${encodeURIComponent(id)}/delete`, {
      method: 'POST',
      body: JSON.stringify({ hard }),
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

  getKnowledgeGraph(focusNoteId?: string, depth = 1): Promise<KnowledgeGraphResponse> {
    const params = new URLSearchParams();
    if (focusNoteId) params.set('focus', focusNoteId);
    if (focusNoteId && depth) params.set('depth', String(depth));
    const qs = params.toString();
    return apiFetch<KnowledgeGraphResponse>(`/api/graph${qs ? `?${qs}` : ''}`);
  },

  getNoteLinks(noteId: string, signal?: AbortSignal): Promise<NoteLinksResponse> {
    return apiFetch<NoteLinksResponse>(`/api/notes/${encodeURIComponent(noteId)}/links`, {
      signal,
    });
  },

  reindexGraph(): Promise<{ ok?: boolean; indexed?: number; [key: string]: unknown }> {
    return apiFetch<{ ok?: boolean; indexed?: number; [key: string]: unknown }>(
      '/api/graph/reindex',
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },

  openOrCreateDailyNote(date?: string): Promise<{
    note: NoteRecord;
    created: boolean;
    date: string;
    folder_id: string | null;
    folder?: FolderRecord;
  }> {
    return apiFetch('/api/daily-note', {
      method: 'POST',
      body: JSON.stringify(date ? { date } : {}),
    });
  },

  scaffoldParaFolders(): Promise<{ folders: FolderRecord[] }> {
    return apiFetch<{ folders: FolderRecord[] }>('/api/para/scaffold', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
};
