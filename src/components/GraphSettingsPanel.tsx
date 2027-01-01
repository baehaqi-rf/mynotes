import { Pause, Play, RotateCcw, Search, X } from 'lucide-react';
import type { ParaCategory } from '@shared/types';
import { PARA_COLORS } from '@shared/wikilinks';
import type { ObsidianGraphSettings } from '@/utils/graphSettings';

interface GraphSettingsPanelProps {
  mode: 'local' | 'full';
  settings: ObsidianGraphSettings;
  onChange: (patch: Partial<ObsidianGraphSettings>) => void;
  onReset: () => void;
  onClose: () => void;
  isAnimating?: boolean;
  onToggleAnimate?: () => void;
}

const PARA_GROUP_ORDER: Array<{ key: ParaCategory; label: string }> = [
  { key: 'projects', label: 'Projects' },
  { key: 'areas', label: 'Areas' },
  { key: 'resources', label: 'Resources' },
  { key: 'archives', label: 'Archives' },
  { key: 'daily', label: 'Daily Notes' },
  { key: 'other', label: 'General' },
];

function ObsidianToggle({
  label,
  checked,
  onChange,
  hint,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  hint?: string;
}) {
  return (
    <label
      title={hint}
      className="flex cursor-pointer items-center justify-between gap-2 py-1 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
    >
      <span className="select-none truncate">{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full transition-colors ${
          checked ? 'bg-[#7c3aed] dark:bg-[#8b5cf6]' : 'bg-[var(--border-strong)]/70'
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform ${
            checked ? 'translate-x-[15px]' : 'translate-x-[2px]'
          }`}
        />
      </button>
    </label>
  );
}

function ObsidianSlider({
  label,
  value,
  min,
  max,
  step,
  displayValue,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  displayValue?: string;
  onChange: (next: number) => void;
}) {
  return (
    <div className="py-1">
      <div className="mb-1 flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-secondary)]">
        <span className="select-none">{label}</span>
        {displayValue !== undefined && (
          <span className="font-mono text-[10.5px] text-[var(--text-muted)]">{displayValue}</span>
        )}
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-label={label}
        className="obsidian-range w-full"
      />
    </div>
  );
}

export function GraphSettingsPanel({
  mode,
  settings,
  onChange,
  onReset,
  onClose,
  isAnimating = false,
  onToggleAnimate,
}: GraphSettingsPanelProps) {
  return (
    <div
      role="region"
      aria-label={mode === 'local' ? 'Local graph settings' : 'Graph view settings'}
      className={`flex max-h-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-elevated)]/95 text-[var(--text-primary)] shadow-xl backdrop-blur-md ${
        mode === 'local' ? 'w-56' : 'w-64'
      }`}
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
        <span className="text-[11.5px] font-semibold tracking-tight text-[var(--text-primary)]">
          {mode === 'local' ? 'Local graph' : 'Graph settings'}
        </span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={onReset}
            title="Restore default settings"
            aria-label="Restore default settings"
            className="rounded p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            title="Close settings"
            aria-label="Close settings"
            className="rounded p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Collapsible Obsidian Sections */}
      <div className="min-h-0 flex-1 divide-y divide-[var(--border-subtle)] overflow-y-auto">
        {/* 1. Filters */}
        <details className="obsidian-details" open>
          <summary className="obsidian-summary px-3 py-2 text-[11.5px] font-semibold text-[var(--text-primary)]">
            Filters
          </summary>
          <div className="space-y-1 px-3 pb-3 pt-1">
            {mode === 'full' ? (
              <>
                <div className="relative mb-2">
                  <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    value={settings.searchQuery}
                    onChange={(e) => onChange({ searchQuery: e.target.value })}
                    placeholder="Search files, path:, #tag…"
                    aria-label="Filter graph files"
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-base)] py-1 pl-7 pr-6 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[#8b5cf6]"
                  />
                  {settings.searchQuery && (
                    <button
                      type="button"
                      onClick={() => onChange({ searchQuery: '' })}
                      aria-label="Clear search"
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
                <ObsidianToggle
                  label="Tags"
                  checked={settings.showTags}
                  onChange={(showTags) => onChange({ showTags })}
                  hint="Tampilkan #tag sebagai node di graph"
                />
                <ObsidianToggle
                  label="Existing files only"
                  checked={settings.existingOnly}
                  onChange={(existingOnly) => onChange({ existingOnly })}
                  hint="Sembunyikan tautan ke catatan yang belum dibuat"
                />
                <ObsidianToggle
                  label="Orphans"
                  checked={settings.showOrphans}
                  onChange={(showOrphans) => onChange({ showOrphans })}
                  hint="Tampilkan catatan tanpa tautan"
                />
                <ObsidianToggle
                  label="Folder clusters"
                  checked={settings.showFolderClusters}
                  onChange={(showFolderClusters) => onChange({ showFolderClusters })}
                  hint="Hubungkan catatan di folder yang sama dengan garis halus"
                />
              </>
            ) : (
              <>
                <ObsidianSlider
                  label="Depth"
                  value={settings.depth}
                  min={1}
                  max={3}
                  step={1}
                  displayValue={`${settings.depth}`}
                  onChange={(v) => onChange({ depth: (v === 2 ? 2 : v === 3 ? 3 : 1) as 1 | 2 | 3 })}
                />
                <ObsidianToggle
                  label="Incoming links"
                  checked={settings.showIncoming}
                  onChange={(showIncoming) => onChange({ showIncoming })}
                />
                <ObsidianToggle
                  label="Outgoing links"
                  checked={settings.showOutgoing}
                  onChange={(showOutgoing) => onChange({ showOutgoing })}
                />
                <ObsidianToggle
                  label="Neighbor links"
                  checked={settings.showNeighborLinks}
                  onChange={(showNeighborLinks) => onChange({ showNeighborLinks })}
                />
                <ObsidianToggle
                  label="Tags"
                  checked={settings.showTags}
                  onChange={(showTags) => onChange({ showTags })}
                />
                <ObsidianToggle
                  label="Existing files only"
                  checked={settings.existingOnly}
                  onChange={(existingOnly) => onChange({ existingOnly })}
                />
                <ObsidianToggle
                  label="Folder clusters"
                  checked={settings.showFolderClusters}
                  onChange={(showFolderClusters) => onChange({ showFolderClusters })}
                />
              </>
            )}
          </div>
        </details>

        {/* 2. Groups */}
        <details className="obsidian-details" open={mode === 'full'}>
          <summary className="obsidian-summary px-3 py-2 text-[11.5px] font-semibold text-[var(--text-primary)]">
            Groups
          </summary>
          <div className="space-y-1.5 px-3 pb-3 pt-1">
            <ObsidianToggle
              label="Color by PARA"
              checked={settings.colorByPara}
              onChange={(colorByPara) => onChange({ colorByPara })}
              hint="Warnai node berdasarkan kategori folder PARA"
            />
            <div className="space-y-0.5 pt-0.5">
              {PARA_GROUP_ORDER.map((group) => {
                const active = mode === 'full' && settings.paraFilter === group.key;
                const color = PARA_COLORS[group.key];
                if (mode === 'local') {
                  return (
                    <div
                      key={group.key}
                      className="flex items-center justify-between px-1 py-0.5 text-[11.5px] text-[var(--text-secondary)]"
                    >
                      <span>{group.label}</span>
                      <span
                        className="h-2.5 w-2.5 rounded-full"
                        style={{
                          backgroundColor: settings.colorByPara ? color.fill : '#888888',
                        }}
                      />
                    </div>
                  );
                }
                return (
                  <button
                    key={group.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() =>
                      onChange({
                        paraFilter: settings.paraFilter === group.key ? 'all' : group.key,
                      })
                    }
                    className={`flex w-full items-center justify-between rounded px-1.5 py-1 text-[11.5px] transition-colors ${
                      active
                        ? 'bg-[#8b5cf6]/15 font-medium text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span className="truncate">{group.label}</span>
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{
                        backgroundColor: settings.colorByPara ? color.fill : '#888888',
                      }}
                    />
                  </button>
                );
              })}
              {mode === 'full' && settings.paraFilter !== 'all' && (
                <button
                  type="button"
                  onClick={() => onChange({ paraFilter: 'all' })}
                  className="mt-1 w-full rounded bg-[var(--surface-hover)] py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  Show all groups
                </button>
              )}
            </div>
          </div>
        </details>

        {/* 3. Display */}
        <details className="obsidian-details">
          <summary className="obsidian-summary px-3 py-2 text-[11.5px] font-semibold text-[var(--text-primary)]">
            Display
          </summary>
          <div className="space-y-1 px-3 pb-3 pt-1">
            <ObsidianToggle
              label="Arrows"
              checked={settings.showArrows}
              onChange={(showArrows) => onChange({ showArrows })}
              hint="Tampilkan panah arah wikilink"
            />
            <ObsidianSlider
              label="Text fade threshold"
              value={settings.textFadeThreshold}
              min={-3}
              max={3}
              step={0.5}
              displayValue={settings.textFadeThreshold.toFixed(1)}
              onChange={(textFadeThreshold) => onChange({ textFadeThreshold })}
            />
            <ObsidianSlider
              label="Node size"
              value={settings.nodeSize}
              min={0.5}
              max={2.2}
              step={0.1}
              displayValue={`${settings.nodeSize.toFixed(1)}×`}
              onChange={(nodeSize) => onChange({ nodeSize })}
            />
            <ObsidianSlider
              label="Link thickness"
              value={settings.linkThickness}
              min={0.5}
              max={2.5}
              step={0.1}
              displayValue={`${settings.linkThickness.toFixed(1)}×`}
              onChange={(linkThickness) => onChange({ linkThickness })}
            />
            {mode === 'full' && onToggleAnimate && (
              <button
                type="button"
                onClick={onToggleAnimate}
                className={`mt-1.5 inline-flex w-full items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11.5px] font-medium transition-colors ${
                  isAnimating
                    ? 'bg-[#7c3aed] text-white hover:bg-[#6d28d9]'
                    : 'border border-[var(--border-subtle)] bg-[var(--surface-base)] text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                }`}
              >
                {isAnimating ? (
                  <>
                    <Pause className="h-3 w-3" />
                    Stop animation
                  </>
                ) : (
                  <>
                    <Play className="h-3 w-3" />
                    Animate
                  </>
                )}
              </button>
            )}
          </div>
        </details>

        {/* 4. Forces */}
        <details className="obsidian-details">
          <summary className="obsidian-summary px-3 py-2 text-[11.5px] font-semibold text-[var(--text-primary)]">
            Forces
          </summary>
          <div className="space-y-1 px-3 pb-3 pt-1">
            <ObsidianSlider
              label="Center force"
              value={settings.centerForce}
              min={0.05}
              max={1.0}
              step={0.05}
              displayValue={settings.centerForce.toFixed(2)}
              onChange={(centerForce) => onChange({ centerForce })}
            />
            <ObsidianSlider
              label="Repel force"
              value={settings.repelForce}
              min={0.2}
              max={2.0}
              step={0.1}
              displayValue={settings.repelForce.toFixed(1)}
              onChange={(repelForce) => onChange({ repelForce })}
            />
            <ObsidianSlider
              label="Link force"
              value={settings.linkForce}
              min={0.1}
              max={1.0}
              step={0.05}
              displayValue={settings.linkForce.toFixed(2)}
              onChange={(linkForce) => onChange({ linkForce })}
            />
            <ObsidianSlider
              label="Link distance"
              value={settings.linkDistance}
              min={40}
              max={240}
              step={5}
              displayValue={`${settings.linkDistance}`}
              onChange={(linkDistance) => onChange({ linkDistance })}
            />
          </div>
        </details>
      </div>
    </div>
  );
}
