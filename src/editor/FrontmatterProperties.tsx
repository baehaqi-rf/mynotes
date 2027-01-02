import { FileCode2, ListFilter } from 'lucide-react';
import type { FrontmatterProperty } from '@shared/frontmatter';

interface FrontmatterPropertiesProps {
  properties: FrontmatterProperty[];
  onEditRaw: () => void;
}

/**
 * Obsidian-style collapsible Properties bar displayed above the Visual editor
 * whenever a note contains leading YAML frontmatter (e.g. `SKILL.md` or `#prompt` templates).
 */
export function FrontmatterProperties({ properties, onEditRaw }: FrontmatterPropertiesProps) {
  if (properties.length === 0) return null;

  return (
    <details
      className="obsidian-details mb-5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-sidebar)]/70"
      open
    >
      <summary className="obsidian-summary flex items-center justify-between gap-2 px-3 py-2 text-[11.5px] font-semibold text-[var(--text-secondary)]">
        <span className="flex flex-1 items-center gap-1.5">
          <ListFilter className="h-3.5 w-3.5 text-[#8b5cf6]" />
          <span>Properties</span>
          <span className="font-mono text-[10.5px] font-normal text-[var(--text-muted)]">
            {properties.length}
          </span>
        </span>
        <button
          type="button"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onEditRaw();
          }}
          title="Edit YAML frontmatter in Raw Markdown"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        >
          <FileCode2 className="h-3 w-3" />
          <span>Edit YAML</span>
        </button>
      </summary>

      <div className="divide-y divide-[var(--border-subtle)]/70 border-t border-[var(--border-subtle)]/70 px-3 py-1 text-xs">
        {properties.map((prop) => (
          <div
            key={prop.key}
            className="grid grid-cols-[minmax(96px,140px)_1fr] items-start gap-3 py-1.5"
          >
            <span className="truncate font-mono text-[11px] font-medium text-[var(--text-muted)]">
              {prop.key}
            </span>
            <div className="min-w-0">
              {prop.kind === 'list' && prop.items ? (
                <div className="flex flex-wrap gap-1">
                  {prop.items.map((item, idx) => (
                    <span
                      key={`${prop.key}-${idx}`}
                      className="rounded bg-[var(--surface-elevated)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)] ring-1 ring-[var(--border-subtle)]"
                    >
                      {item}
                    </span>
                  ))}
                </div>
              ) : prop.kind === 'boolean' ? (
                <span className="inline-flex rounded bg-[#8b5cf6]/12 px-1.5 py-0.5 font-mono text-[11px] font-medium text-[#7c3aed] dark:text-[#a882ff]">
                  {prop.value}
                </span>
              ) : prop.kind === 'multiline' ? (
                <p className="whitespace-pre-wrap break-words text-[12px] leading-relaxed text-[var(--text-primary)]">
                  {prop.value}
                </p>
              ) : (
                <span className="break-words text-[12px] text-[var(--text-primary)]">
                  {prop.value || <span className="italic text-[var(--text-muted)]">empty</span>}
                </span>
              )}
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}
