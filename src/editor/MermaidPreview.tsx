import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AlertCircle,
  Download,
  ImageDown,
  Maximize2,
  Minus,
  Plus,
  RotateCcw,
  X,
} from 'lucide-react';
import { ModalDialog } from '@/components/ModalDialog';
import { detectIsDarkTheme, sanitizeMermaidSvg } from '@/editor/mermaidUtils';

interface MermaidPreviewProps {
  code: string;
  onToast?: (msg: string) => void;
}

// Serialize Mermaid initialize+render calls so concurrent diagrams on the same page never race themes
let renderQueue: Promise<unknown> = Promise.resolve();

async function renderMermaidSerialized(
  id: string,
  code: string,
  isDark: boolean,
): Promise<string> {
  const run = async (): Promise<string> => {
    const mermaid = (await import('mermaid')).default;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: isDark ? 'dark' : 'default',
      fontFamily: '"Inter", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      flowchart: {
        curve: 'basis',
        useMaxWidth: true,
      },
      sequence: {
        useMaxWidth: true,
      },
      er: {
        useMaxWidth: true,
      },
      state: {
        useMaxWidth: true,
      },
    });
    const { svg } = await mermaid.render(id, code);
    return sanitizeMermaidSvg(svg);
  };

  const task = renderQueue.then(run, run);
  renderQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function parseSvgDimensions(svgString: string): { width: number; height: number } {
  try {
    const doc = new DOMParser().parseFromString(svgString, 'image/svg+xml');
    const svgEl = doc.querySelector('svg');
    if (!svgEl) return { width: 800, height: 480 };
    const viewBox = svgEl.getAttribute('viewBox');
    if (viewBox) {
      const parts = viewBox.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        return { width: Math.ceil(parts[2]), height: Math.ceil(parts[3]) };
      }
    }
    const w = parseFloat(svgEl.getAttribute('width') || '');
    const h = parseFloat(svgEl.getAttribute('height') || '');
    if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
      return { width: Math.ceil(w), height: Math.ceil(h) };
    }
  } catch {
    // Fallback below
  }
  return { width: 800, height: 480 };
}

export function MermaidPreview({ code, onToast }: MermaidPreviewProps) {
  const rawId = useId();
  const safeBaseId = `mermaid-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const renderCounterRef = useRef(0);

  const [isDark, setIsDark] = useState<boolean>(() => detectIsDarkTheme());
  const [svgHtml, setSvgHtml] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [fullscreenOpen, setFullscreenOpen] = useState<boolean>(false);
  const [zoom, setZoom] = useState<number>(1);

  // Stay synchronized with Osmium light/dark theme switching
  useEffect(() => {
    const updateTheme = () => setIsDark(detectIsDarkTheme());
    const observer = new MutationObserver(updateTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });

    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    media?.addEventListener('change', updateTheme);
    return () => {
      observer.disconnect();
      media?.removeEventListener('change', updateTheme);
    };
  }, []);

  // Debounced lazy Mermaid rendering
  useEffect(() => {
    const trimmed = code.trim();
    if (!trimmed) {
      setSvgHtml('');
      setErrorMsg(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      const renderId = `${safeBaseId}-${++renderCounterRef.current}`;
      void renderMermaidSerialized(renderId, trimmed, isDark)
        .then((sanitized) => {
          if (cancelled) return;
          setSvgHtml(sanitized);
          setErrorMsg(null);
          setLoading(false);
        })
        .catch((err) => {
          if (cancelled) return;
          const msg = err instanceof Error ? err.message : 'Syntax diagram Mermaid tidak valid';
          setErrorMsg(msg.replace(/^(Parse error|Syntax error)/i, '$1'));
          setLoading(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [code, isDark, safeBaseId]);

  const handleExportSvg = useCallback(() => {
    if (!svgHtml) return;
    const blob = new Blob([svgHtml], { type: 'image/svg+xml;charset=utf-8' });
    downloadBlob(blob, `osmium-diagram-${Date.now()}.svg`);
    onToast?.('Diagram exported as .svg');
  }, [svgHtml, onToast]);

  const handleExportPng = useCallback(() => {
    if (!svgHtml) return;
    const { width, height } = parseSvgDimensions(svgHtml);
    const pad = 24;
    const scale = 2;
    const img = new Image();
    const svgBlob = new Blob([svgHtml], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);

    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = (width + pad * 2) * scale;
        canvas.height = (height + pad * 2) * scale;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          onToast?.('Failed to create PNG canvas');
          return;
        }
        ctx.scale(scale, scale);
        ctx.fillStyle = isDark ? '#14181d' : '#ffffff';
        ctx.fillRect(0, 0, width + pad * 2, height + pad * 2);
        ctx.drawImage(img, pad, pad, width, height);
        canvas.toBlob((blob) => {
          if (!blob) {
            onToast?.('Failed to export PNG');
            return;
          }
          downloadBlob(blob, `osmium-diagram-${Date.now()}.png`);
          onToast?.('Diagram exported as .png');
        }, 'image/png');
      } catch {
        onToast?.('PNG export failed — try exporting .svg');
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      onToast?.('PNG export failed — try exporting .svg');
    };
    img.src = url;
  }, [svgHtml, isDark, onToast]);

  if (!code.trim()) {
    return (
      <div className="flex min-h-[120px] items-center justify-center p-6 text-center text-xs text-[var(--text-muted)]">
        Ketik sintaks Mermaid atau pilih template di atas untuk melihat diagram alur.
      </div>
    );
  }

  return (
    <div className="relative flex flex-col bg-[var(--surface-base)]">
      {/* Diagram action bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)]/70 bg-[var(--surface-code-header)]/45 px-3 py-1.5 text-[11px]">
        <span className="font-medium text-[var(--text-muted)]">
          {loading ? 'Merender diagram…' : errorMsg ? 'Perlu perbaikan sintaks' : 'Diagram Preview'}
        </span>

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!svgHtml}
            onClick={handleExportSvg}
            title="Export diagram as .svg"
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <Download className="h-3 w-3" />
            <span>SVG</span>
          </button>
          <button
            type="button"
            disabled={!svgHtml}
            onClick={handleExportPng}
            title="Export diagram as .png"
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <ImageDown className="h-3 w-3" />
            <span>PNG</span>
          </button>
          <button
            type="button"
            disabled={!svgHtml}
            onClick={() => {
              setZoom(1);
              setFullscreenOpen(true);
            }}
            title="Expand diagram fullscreen"
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <Maximize2 className="h-3 w-3" />
            <span className="hidden sm:inline">Expand</span>
          </button>
        </div>
      </div>

      {/* Rendered Diagram Canvas */}
      <div className="overflow-x-auto p-4">
        {errorMsg ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 font-mono text-[11.5px] leading-relaxed text-amber-800 dark:text-amber-200"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
            <pre className="m-0 overflow-x-auto whitespace-pre-wrap">{errorMsg}</pre>
          </div>
        ) : svgHtml ? (
          <div
            className="osmium-mermaid-canvas flex min-h-[80px] justify-center [&_svg]:max-w-full [&_svg]:h-auto"
            dangerouslySetInnerHTML={{ __html: svgHtml }}
          />
        ) : (
          <div className="flex min-h-[100px] items-center justify-center text-xs text-[var(--text-muted)]">
            Memuat Mermaid renderer…
          </div>
        )}
      </div>

      {/* Fullscreen Zoom Viewer Modal */}
      <ModalDialog
        open={fullscreenOpen}
        onClose={() => setFullscreenOpen(false)}
        labelledBy={`${safeBaseId}-modal-title`}
        className="max-w-6xl"
      >
        <div className="flex h-[82vh] flex-col bg-[var(--surface-base)]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-sidebar)] px-4 py-2.5">
            <h2
              id={`${safeBaseId}-modal-title`}
              className="text-sm font-semibold text-[var(--text-primary)]"
            >
              Diagram Preview
            </h2>
            <div className="flex items-center gap-1.5">
              <div className="inline-flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-base)] p-0.5">
                <button
                  type="button"
                  aria-label="Zoom out"
                  onClick={() => setZoom((z) => Math.max(0.4, Number((z - 0.2).toFixed(2))))}
                  className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
                <span className="min-w-[3.2rem] text-center font-mono text-[11px] font-medium text-[var(--text-primary)]">
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  type="button"
                  aria-label="Zoom in"
                  onClick={() => setZoom((z) => Math.min(3, Number((z + 0.2).toFixed(2))))}
                  className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="Reset zoom"
                  onClick={() => setZoom(1)}
                  className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
              </div>
              <button
                type="button"
                onClick={handleExportSvg}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
              >
                <Download className="h-3.5 w-3.5" />
                SVG
              </button>
              <button
                type="button"
                onClick={handleExportPng}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-base)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
              >
                <ImageDown className="h-3.5 w-3.5" />
                PNG
              </button>
              <button
                type="button"
                aria-label="Close diagram preview"
                onClick={() => setFullscreenOpen(false)}
                className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-auto p-6">
            <div
              className="mx-auto flex w-fit min-w-full justify-center transition-transform duration-150"
              style={{ transform: `scale(${zoom})`, transformOrigin: 'top center' }}
              dangerouslySetInnerHTML={{ __html: svgHtml }}
            />
          </div>
        </div>
      </ModalDialog>
    </div>
  );
}
