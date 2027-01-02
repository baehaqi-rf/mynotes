import { useMemo, useState, type FormEvent } from 'react';
import {
  Archive,
  ArrowRight,
  BookOpen,
  Brain,
  CalendarDays,
  Compass,
  FilePlus2,
  FolderKanban,
  Network,
  Pin,
  Search,
  Send,
  Sparkles,
  Terminal,
  Unlink,
} from 'lucide-react';
import {
  splitFrontmatter,
  getFrontmatterProperty,
  extractTemplateVariables,
} from '@shared/frontmatter';
import type { KnowledgeGraphResponse } from '@shared/types';
import {
  buildNoteExcerpt,
  classifyParaCategory,
  formatWibDate,
  PARA_COLORS,
} from '@shared/wikilinks';
import type { LocalFolder, LocalNote } from '@/db/dexie';
import { countNotesInFolderSubtree } from '@/utils/folderTree';

interface OsmiumHomeHubProps {
  folders: LocalFolder[];
  notes: LocalNote[];
  folderPaths: Map<string, string>;
  graph: KnowledgeGraphResponse;
  userEmail: string | null;
  onSelectNote: (noteId: string) => void;
  onCreateNote: (folderId?: string | null) => void;
  onCreateTemplateNote: (kind: 'skill' | 'prompt') => void;
  onOpenDailyNote: () => void;
  onQuickCapture: (entry: string) => Promise<boolean>;
  onOpenCommandPalette: () => void;
  onOpenNeuralMap: () => void;
  onOpenFolderFilter: (folderId: string) => void;
  onSetupParaFolders: () => void;
}

const PROMPT_FOLDER_REGEX = /\b(?:ai\s*)?(?:skills?|prompts?)\b/i;

function getWibGreeting(): { greeting: string; dateLabel: string } {
  const now = new Date();
  const hourParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const hour = Number(hourParts.find((p) => p.type === 'hour')?.value ?? '12');

  let greeting = 'Selamat Malam';
  if (hour >= 4 && hour < 11) greeting = 'Selamat Pagi';
  else if (hour >= 11 && hour < 15) greeting = 'Selamat Siang';
  else if (hour >= 15 && hour < 19) greeting = 'Selamat Sore';

  const dateLabel = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(now);

  return { greeting, dateLabel };
}

function formatRelativeTime(timestamp: number): string {
  const diffMs = Math.max(0, Date.now() - timestamp);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'Baru saja';
  if (mins < 60) return `${mins}m lalu`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}j lalu`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}h lalu`;
  return new Intl.DateTimeFormat('id-ID', {
    day: 'numeric',
    month: 'short',
  }).format(new Date(timestamp));
}

export function OsmiumHomeHub({
  folders,
  notes,
  folderPaths,
  graph,
  userEmail,
  onSelectNote,
  onCreateNote,
  onCreateTemplateNote,
  onOpenDailyNote,
  onQuickCapture,
  onOpenCommandPalette,
  onOpenNeuralMap,
  onOpenFolderFilter,
  onSetupParaFolders,
}: OsmiumHomeHubProps) {
  const [captureInput, setCaptureInput] = useState('');
  const [capturing, setCapturing] = useState(false);
  const [lastCapturedText, setLastCapturedText] = useState<string | null>(null);

  const { greeting, dateLabel } = getWibGreeting();
  const todayWib = formatWibDate();
  const userName = userEmail ? userEmail.split('@')[0] : null;

  const activeNotes = useMemo(() => notes.filter((n) => n.deleted_at === null), [notes]);
  const activeFolders = useMemo(
    () => folders.filter((f) => f.deleted_at === null),
    [folders],
  );

  const pinnedAndRecentNotes = useMemo(() => {
    return [...activeNotes]
      .sort((a, b) =>
        a.is_pinned !== b.is_pinned
          ? a.is_pinned
            ? -1
            : 1
          : b.updated_at - a.updated_at,
      )
      .slice(0, 6);
  }, [activeNotes]);

  const aiLibraryNotes = useMemo(() => {
    const out: Array<{
      note: LocalNote;
      kind: 'skill' | 'prompt';
      folderPath: string;
      description: string;
      varCount: number;
    }> = [];

    const sorted = [...activeNotes].sort((a, b) =>
      a.is_pinned !== b.is_pinned ? (a.is_pinned ? -1 : 1) : b.updated_at - a.updated_at,
    );

    for (const note of sorted) {
      const tags = note.tags.map((t) => t.toLowerCase());
      const folderPath = note.folder_id ? folderPaths.get(note.folder_id) ?? '' : '';
      const hasSkillTag = tags.includes('skill') || tags.includes('skills');
      const hasPromptTag = tags.includes('prompt') || tags.includes('prompts');
      const inSkillFolder = /\bskills?\b/i.test(folderPath);
      const inPromptFolder = PROMPT_FOLDER_REGEX.test(folderPath);

      if (!hasSkillTag && !hasPromptTag && !inPromptFolder) continue;

      const kind: 'skill' | 'prompt' =
        hasSkillTag || (inSkillFolder && !hasPromptTag) ? 'skill' : 'prompt';

      let description = '';
      let varCount = 0;
      if (note.is_content_loaded && note.content_md) {
        const { body, properties } = splitFrontmatter(note.content_md);
        description =
          getFrontmatterProperty(properties, 'description')?.value.trim() ||
          buildNoteExcerpt(body, 110);
        varCount = extractTemplateVariables(body).length;
      } else if (note.tags.length > 0) {
        description = note.tags.map((t) => `#${t}`).join(' · ');
      }

      out.push({ note, kind, folderPath, description, varCount });
      if (out.length >= 6) break;
    }

    return out;
  }, [activeNotes, folderPaths]);

  const paraSummary = useMemo(() => {
    const defs = [
      {
        key: 'projects' as const,
        label: 'Projects',
        subtitle: 'Proyek aktif & deadline',
        icon: FolderKanban,
      },
      {
        key: 'areas' as const,
        label: 'Areas',
        subtitle: 'Tanggung jawab rutin',
        icon: Compass,
      },
      {
        key: 'resources' as const,
        label: 'Resources',
        subtitle: 'Referensi, skill & topik',
        icon: BookOpen,
      },
      {
        key: 'archives' as const,
        label: 'Archives',
        subtitle: 'Arsip selesai & pasif',
        icon: Archive,
      },
    ];

    return defs.map((def) => {
      const rootMatch =
        activeFolders.find(
          (f) => f.parent_id === null && classifyParaCategory(f.name) === def.key,
        ) ??
        activeFolders.find(
          (f) => classifyParaCategory(folderPaths.get(f.id) ?? f.name) === def.key,
        ) ??
        null;

      const count = rootMatch
        ? countNotesInFolderSubtree(activeFolders, activeNotes, rootMatch.id)
        : activeNotes.filter((n) => {
            const path = n.folder_id ? folderPaths.get(n.folder_id) ?? '' : '';
            return classifyParaCategory(path, n.title) === def.key;
          }).length;

      return {
        ...def,
        folderId: rootMatch?.id ?? null,
        folderName: rootMatch?.name ?? null,
        count,
        colors: PARA_COLORS[def.key],
      };
    });
  }, [activeFolders, activeNotes, folderPaths]);

  const hasParaFolders = paraSummary.some((p) => p.folderId !== null);

  const graphStats = useMemo(() => {
    const noteNodes = graph.nodes.filter((n) => !n.is_ghost);
    const connectedIds = new Set<string>();
    for (const e of graph.edges) {
      connectedIds.add(e.source);
      connectedIds.add(e.target);
    }
    const orphanCount = noteNodes.filter((n) => !connectedIds.has(n.id)).length;
    return {
      noteCount: activeNotes.length,
      edgeCount: graph.edges.length,
      orphanCount,
    };
  }, [activeNotes.length, graph.edges, graph.nodes]);

  const todayDailyNote = useMemo(
    () => activeNotes.find((n) => n.title.trim() === todayWib) ?? null,
    [activeNotes, todayWib],
  );

  const handleCaptureSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = captureInput.trim();
    if (!cleaned || capturing) return;
    setCapturing(true);
    try {
      const ok = await onQuickCapture(cleaned);
      if (ok) {
        setLastCapturedText(cleaned);
        setCaptureInput('');
      }
    } finally {
      setCapturing(false);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto bg-[var(--surface-base)]">
      <div className="mx-auto w-full max-w-5xl space-y-7 px-4 py-6 sm:px-8 sm:py-8">
        {/* 1. Header Sapaan + Tanggal WIB + Aksi Cepat */}
        <section className="rounded-2xl border border-[var(--border-subtle)] bg-gradient-to-br from-[var(--surface-sidebar)] via-[var(--surface-base)] to-[var(--surface-sidebar)] p-5 shadow-2xs sm:p-6">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex items-start gap-3.5">
              <span
                aria-hidden="true"
                className="relative flex h-11 w-11 shrink-0 flex-col items-center justify-center rounded-xl border border-sky-300/35 bg-gradient-to-br from-slate-700 via-slate-800 to-slate-950 text-slate-50 shadow-xs"
              >
                <span className="absolute top-[3.5px] left-[5px] font-mono text-[8px] leading-none font-semibold text-sky-200/85">
                  76
                </span>
                <span className="mt-1.5 font-display text-[17px] leading-none font-bold tracking-tight">
                  Os
                </span>
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                    {dateLabel} · WIB
                  </span>
                  <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                    {graphStats.noteCount} catatan · {graphStats.edgeCount} link
                  </span>
                </div>
                <h1 className="mt-1.5 font-display text-xl font-bold tracking-tight text-[var(--text-primary)] sm:text-2xl">
                  {greeting}
                  {userName ? `, ${userName}` : ''}
                </h1>
                <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                  Pusat kendali Osmium Second Brain — tangkap ide, lanjutkan catatan, dan kelola
                  AI Skills/Prompts.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => onCreateNote(null)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-opacity hover:opacity-90"
              >
                <FilePlus2 className="h-3.5 w-3.5" />
                <span>Catatan Baru</span>
              </button>
              <button
                type="button"
                onClick={onOpenDailyNote}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-cyan-500/45 hover:bg-cyan-500/10"
              >
                <CalendarDays className="h-3.5 w-3.5 text-cyan-500" />
                <span>{todayDailyNote ? 'Daily Note Hari Ini' : 'Buat Daily Note'}</span>
              </button>
              <button
                type="button"
                onClick={onOpenNeuralMap}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[#8b5cf6]/45 hover:bg-[#8b5cf6]/10"
              >
                <Brain className="h-3.5 w-3.5 text-[#8b5cf6]" />
                <span>Second Brain</span>
              </button>
              <button
                type="button"
                onClick={onOpenCommandPalette}
                title="Cari catatan & kode (⌘K)"
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-3 py-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <Search className="h-3.5 w-3.5" />
                <span>Cari</span>
                <kbd className="hidden rounded border border-[var(--border-subtle)] bg-[var(--surface-sidebar)] px-1 font-mono text-[10px] sm:inline">
                  ⌘K
                </kbd>
              </button>
            </div>
          </div>

          {/* 2. Quick Capture ke Daily Note Hari Ini (Inbox / Ide Cepat) */}
          <form onSubmit={(e) => void handleCaptureSubmit(e)} className="mt-5">
            <label htmlFor="osmium-quick-capture" className="sr-only">
              Quick Capture ke Daily Note hari ini
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <div className="relative flex-1">
                <Sparkles className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--accent)]" />
                <input
                  id="osmium-quick-capture"
                  type="text"
                  value={captureInput}
                  onChange={(e) => setCaptureInput(e.target.value)}
                  placeholder={`Tangkap ide/tugas cepat ke Daily Note ${todayWib} (Inbox)…`}
                  disabled={capturing}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-base)] py-2.5 pr-3 pl-10 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)] sm:text-sm"
                />
              </div>
              <button
                type="submit"
                disabled={capturing || !captureInput.trim()}
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[var(--text-primary)] px-4 py-2.5 text-xs font-semibold text-[var(--surface-base)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Send className="h-3.5 w-3.5" />
                <span>{capturing ? 'Menyimpan…' : 'Catat ke Daily'}</span>
              </button>
            </div>
            {lastCapturedText && (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
                <span className="truncate">
                  Tersimpan ke Inbox <span className="font-mono">{todayWib}</span>: “{lastCapturedText}”
                </span>
                <button
                  type="button"
                  onClick={onOpenDailyNote}
                  className="inline-flex items-center gap-1 font-medium text-[var(--accent)] hover:underline"
                >
                  <span>Buka Daily Note</span>
                  <ArrowRight className="h-3 w-3" />
                </button>
              </div>
            )}
          </form>
        </section>

        {/* 3. Pinned & Terakhir Dibuka */}
        <section>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-xs font-bold tracking-wider text-[var(--text-secondary)] uppercase">
              <Pin className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>Pinned &amp; Terakhir Dibuka</span>
            </h2>
            {activeNotes.length > 6 && (
              <button
                type="button"
                onClick={onOpenCommandPalette}
                className="text-xs font-medium text-[var(--accent)] hover:underline"
              >
                Lihat semua ({activeNotes.length})
              </button>
            )}
          </div>

          {pinnedAndRecentNotes.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--surface-sidebar)]/50 p-6 text-center text-xs text-[var(--text-secondary)]">
              Belum ada catatan aktif. Klik <strong>Catatan Baru</strong> atau ketik di kolom Quick
              Capture di atas untuk mulai.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {pinnedAndRecentNotes.map((note) => {
                const folderName = note.folder_id ? folderPaths.get(note.folder_id) ?? '' : '';
                const category = classifyParaCategory(folderName, note.title);
                const colors = PARA_COLORS[category];
                const body = note.is_content_loaded
                  ? splitFrontmatter(note.content_md).body
                  : '';
                const excerpt = body ? buildNoteExcerpt(body, 96) : '';

                return (
                  <button
                    key={note.id}
                    type="button"
                    onClick={() => onSelectNote(note.id)}
                    className="group flex flex-col justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-sidebar)]/55 p-3.5 text-left transition-all hover:border-[var(--accent)]/50 hover:bg-[var(--surface-elevated)]"
                  >
                    <div className="min-w-0">
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="line-clamp-1 font-display text-sm font-semibold text-[var(--text-primary)] group-hover:text-[var(--accent)]">
                          {note.title || 'Untitled'}
                        </h3>
                        {note.is_pinned && (
                          <Pin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                        )}
                      </div>
                      <p className="mt-1.5 line-clamp-2 min-h-[2.25em] text-xs leading-relaxed text-[var(--text-secondary)]">
                        {excerpt ||
                          (note.tags.length > 0
                            ? note.tags.map((t) => `#${t}`).join(' ')
                            : 'Buka catatan untuk melihat atau mengedit isi…')}
                      </p>
                    </div>

                    <div className="mt-3 flex items-center justify-between gap-2 pt-2 text-[10.5px] text-[var(--text-muted)]">
                      <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: colors.fill }}
                        />
                        <span className="truncate">{folderName || 'Root'}</span>
                      </span>
                      <span className="shrink-0 font-mono">
                        {formatRelativeTime(note.updated_at)}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* 4. AI Library (#skill & #prompt) + 5. PARA & Graph */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* AI Library */}
          <section className="lg:col-span-7">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-xs font-bold tracking-wider text-[var(--text-secondary)] uppercase">
                <Terminal className="h-3.5 w-3.5 text-[#8b5cf6]" />
                <span>AI Library (#skill &amp; #prompt)</span>
              </h2>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onCreateTemplateNote('skill')}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[#8b5cf6]/45 hover:text-[#7c3aed] dark:hover:text-[#a882ff]"
                >
                  + Skill
                </button>
                <button
                  type="button"
                  onClick={() => onCreateTemplateNote('prompt')}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-cyan-500/45 hover:text-cyan-600 dark:hover:text-cyan-300"
                >
                  + Prompt
                </button>
              </div>
            </div>

            {aiLibraryNotes.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--surface-sidebar)]/50 p-5 text-xs leading-relaxed text-[var(--text-secondary)]">
                <p className="font-medium text-[var(--text-primary)]">
                  Belum ada catatan <code className="font-mono">#skill</code> atau{' '}
                  <code className="font-mono">#prompt</code>.
                </p>
                <p className="mt-1">
                  Beri tag <code className="font-mono">#skill</code> /{' '}
                  <code className="font-mono">#prompt</code> atau simpan di folder{' '}
                  <strong>Skills / Prompts</strong> agar otomatis muncul di sini dan langsung
                  terbaca AI via MCP <code className="font-mono">prompts/list</code>.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {aiLibraryNotes.map(({ note, kind, folderPath, description, varCount }) => (
                  <button
                    key={note.id}
                    type="button"
                    onClick={() => onSelectNote(note.id)}
                    className="flex w-full items-start justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-sidebar)]/55 p-3 text-left transition-colors hover:border-[#8b5cf6]/45 hover:bg-[var(--surface-elevated)]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                            kind === 'skill'
                              ? 'bg-[#8b5cf6]/15 text-[#7c3aed] dark:text-[#a882ff]'
                              : 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300'
                          }`}
                        >
                          {kind}
                        </span>
                        <span className="truncate font-display text-xs font-semibold text-[var(--text-primary)] sm:text-sm">
                          {note.title}
                        </span>
                        {varCount > 0 && (
                          <span className="rounded bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)]">
                            {varCount} var
                          </span>
                        )}
                      </div>
                      {(description || folderPath) && (
                        <p className="mt-1 line-clamp-1 text-[11.5px] text-[var(--text-secondary)]">
                          {description || folderPath}
                        </p>
                      )}
                    </div>
                    <ArrowRight className="mt-1 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                  </button>
                ))}
              </div>
            )}
          </section>

          {/* Ringkasan PARA & Knowledge Graph */}
          <section className="space-y-4 lg:col-span-5">
            <div>
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 className="flex items-center gap-2 text-xs font-bold tracking-wider text-[var(--text-secondary)] uppercase">
                  <Network className="h-3.5 w-3.5 text-emerald-500" />
                  <span>Ringkasan PARA</span>
                </h2>
                {!hasParaFolders && (
                  <button
                    type="button"
                    onClick={onSetupParaFolders}
                    className="text-[11px] font-medium text-[var(--accent)] hover:underline"
                  >
                    Buat Folder PARA
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                {paraSummary.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => {
                        if (item.folderId) {
                          onOpenFolderFilter(item.folderId);
                        } else {
                          onSetupParaFolders();
                        }
                      }}
                      className="flex flex-col justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-sidebar)]/55 p-3 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-elevated)]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <Icon className="h-4 w-4" style={{ color: item.colors.fill }} />
                        <span className="font-mono text-sm font-bold text-[var(--text-primary)]">
                          {item.count}
                        </span>
                      </div>
                      <div className="mt-2">
                        <div className="text-xs font-semibold text-[var(--text-primary)]">
                          {item.label}
                        </div>
                        <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                          {item.subtitle}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Second Brain Health */}
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-sidebar)]/55 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                  <Brain className="h-4 w-4 text-[#8b5cf6]" />
                  <span>Kesehatan Second Brain</span>
                </div>
                <button
                  type="button"
                  onClick={onOpenNeuralMap}
                  className="text-[11px] font-medium text-[#7c3aed] hover:underline dark:text-[#a882ff]"
                >
                  Buka Graph →
                </button>
              </div>
              <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                <div className="rounded-lg bg-[var(--surface-base)] px-2 py-2">
                  <div className="font-mono text-sm font-bold text-[var(--text-primary)]">
                    {graphStats.noteCount}
                  </div>
                  <div className="text-[10px] text-[var(--text-muted)]">Catatan</div>
                </div>
                <div className="rounded-lg bg-[var(--surface-base)] px-2 py-2">
                  <div className="font-mono text-sm font-bold text-[#7c3aed] dark:text-[#a882ff]">
                    {graphStats.edgeCount}
                  </div>
                  <div className="text-[10px] text-[var(--text-muted)]">Wikilink</div>
                </div>
                <div className="rounded-lg bg-[var(--surface-base)] px-2 py-2">
                  <div className="flex items-center justify-center gap-1 font-mono text-sm font-bold text-amber-600 dark:text-amber-400">
                    <Unlink className="h-3 w-3" />
                    <span>{graphStats.orphanCount}</span>
                  </div>
                  <div className="text-[10px] text-[var(--text-muted)]">Orphan</div>
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
