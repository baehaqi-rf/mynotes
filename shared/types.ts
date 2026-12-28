export interface FolderRecord {
  id: string;
  name: string;
  parent_id: string | null;
  sort_order: number;
  sync_seq: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface NoteMetaRecord {
  id: string;
  folder_id: string | null;
  title: string;
  tags: string[];
  is_pinned: boolean;
  version: number;
  sync_seq: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface NoteRecord extends NoteMetaRecord {
  content_json: string;
  content_md: string;
}

export interface AttachmentRecord {
  id: string;
  note_id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  r2_key: string;
  created_at: number;
}

export interface NoteRevisionRecord {
  id: string;
  note_id: string;
  title: string;
  content_json: string;
  content_md: string;
  version: number;
  created_at: number;
}

export interface WorkspaceResponse {
  folders: FolderRecord[];
  notes: NoteMetaRecord[];
  latest_sync_seq: number;
  user_email: string;
}

export interface SyncDeltaResponse {
  folders: FolderRecord[];
  notes: NoteRecord[];
  next_cursor: number;
  has_more: boolean;
}

export interface SearchResultItem {
  note_id: string;
  title: string;
  snippet: string;
  tags: string[];
  folder_id: string | null;
  updated_at: number;
}

export interface ExportBatchNote {
  id: string;
  folder_id: string | null;
  title: string;
  content_md: string;
  tags: string[];
  is_pinned: boolean;
  sync_seq: number;
  created_at: number;
  updated_at: number;
}

export interface ExportBatchResponse {
  notes: ExportBatchNote[];
  folders: FolderRecord[];
  next_cursor: number;
  has_more: boolean;
}

export interface ConflictErrorPayload {
  error: 'conflict';
  message: string;
  server_note: NoteRecord;
}

export interface DataGridPayload {
  columns: string[];
  rows: string[][];
  title?: string;
}

export type ParaCategory = 'projects' | 'areas' | 'resources' | 'archives' | 'daily' | 'other';

export interface NoteLinkRecord {
  source_note_id: string;
  target_note_id: string | null;
  target_title: string;
  alias: string | null;
  context_snippet: string;
}

export interface GraphNode {
  id: string;
  title: string;
  folder_id: string | null;
  folder_path: string;
  para_category: ParaCategory;
  tags: string[];
  is_ghost: boolean;
  is_pinned: boolean;
  updated_at: number;
  excerpt: string;
  link_count: number;
}

export interface GraphEdge {
  source: string;
  target: string;
  type: 'wikilink' | 'folder' | 'tag';
  label?: string;
  context?: string;
}

export interface KnowledgeGraphResponse {
  nodes: GraphNode[];
  edges: GraphEdge[];
  stats: {
    total_notes: number;
    total_links: number;
    ghost_links: number;
    orphan_count: number;
  };
}

export interface BacklinkItem {
  source_note_id: string;
  source_title: string;
  source_folder_id: string | null;
  source_folder_path: string;
  context_snippet: string;
  updated_at: number;
}

export interface OutgoingLinkItem {
  target_note_id: string | null;
  target_title: string;
  alias: string | null;
  is_resolved: boolean;
  context_snippet: string;
}

export interface UnlinkedMentionItem {
  source_note_id: string;
  source_title: string;
  source_folder_id: string | null;
  context_snippet: string;
  updated_at: number;
}

export interface NoteLinksResponse {
  note_id: string;
  backlinks: BacklinkItem[];
  outgoing: OutgoingLinkItem[];
  unlinked_mentions: UnlinkedMentionItem[];
}

