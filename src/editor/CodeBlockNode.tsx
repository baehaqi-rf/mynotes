import { useCallback, useEffect, useState } from 'react';
import CodeBlock from '@tiptap/extension-code-block';
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { Check, Copy, Hash, WrapText } from 'lucide-react';
import {
  SUPPORTED_LANGUAGES,
  detectCodeLanguage,
  normalizeLanguage,
} from '@/editor/supportedLanguages';

const shikiPluginKey = new PluginKey<DecorationSet>('shiki-code-highlight');

interface CodeBlockTask {
  pos: number;
  text: string;
  language: string;
}

function createShikiProseMirrorPlugin() {
  let activeGeneration = 0;

  return new Plugin<DecorationSet>({
    key: shikiPluginKey,
    state: {
      init() {
        return DecorationSet.empty;
      },
      apply(tr, oldSet) {
        const meta = tr.getMeta(shikiPluginKey) as DecorationSet | undefined;
        if (meta) {
          return meta;
        }
        if (tr.docChanged) {
          return oldSet.map(tr.mapping, tr.doc);
        }
        return oldSet;
      },
    },
    props: {
      decorations(state) {
        return shikiPluginKey.getState(state);
      },
    },
    view(editorView) {
      let debounceTimer: ReturnType<typeof setTimeout> | null = null;

      const scheduleHighlight = () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          void runHighlight();
        }, 60);
      };

      const runHighlight = async () => {
        if (editorView.isDestroyed) return;
        const gen = ++activeGeneration;
        const doc = editorView.state.doc;
        const tasks: CodeBlockTask[] = [];

        doc.descendants((node, pos) => {
          if (node.type.name === 'codeBlock') {
            tasks.push({
              pos,
              text: node.textContent,
              language: String(node.attrs.language || 'auto'),
            });
          }
        });

        if (tasks.length === 0) {
          const current = shikiPluginKey.getState(editorView.state);
          if (current && current !== DecorationSet.empty) {
            editorView.dispatch(editorView.state.tr.setMeta(shikiPluginKey, DecorationSet.empty));
          }
          return;
        }

        const { tokenizeCode } = await import('@/editor/shikiHighlighter');
        if (gen !== activeGeneration || editorView.isDestroyed) return;

        const allDecorations: Decoration[] = [];
        for (const task of tasks) {
          const spans = await tokenizeCode(task.text, task.language);
          if (gen !== activeGeneration || editorView.isDestroyed) return;
          const contentStart = task.pos + 1;
          for (const span of spans) {
            allDecorations.push(
              Decoration.inline(contentStart + span.from, contentStart + span.to, {
                style: span.style,
                class: 'shiki-token',
              }),
            );
          }
        }

        if (gen !== activeGeneration || editorView.isDestroyed) return;
        const latestDoc = editorView.state.doc;
        // Validate decoration bounds against latest doc
        const safeDecorations = allDecorations.filter(
          (d) => d.from >= 0 && d.to <= latestDoc.content.size && d.from < d.to,
        );
        const decoSet = DecorationSet.create(latestDoc, safeDecorations);
        editorView.dispatch(editorView.state.tr.setMeta(shikiPluginKey, decoSet));
      };

      scheduleHighlight();

      return {
        update(view, prevState) {
          if (!view.state.doc.eq(prevState.doc)) {
            scheduleHighlight();
          }
        },
        destroy() {
          activeGeneration++;
          if (debounceTimer) clearTimeout(debounceTimer);
        },
      };
    },
  });
}

function CodeBlockView({ node, updateAttributes, extension }: NodeViewProps) {
  const [copied, setCopied] = useState(false);
  const rawLang = String(node.attrs.language ?? 'auto');
  const [showLineNumbers, setShowLineNumbers] = useState(() =>
    Boolean(node.attrs.showLineNumbers ?? true),
  );
  const [wordWrap, setWordWrap] = useState(() => Boolean(node.attrs.wordWrap ?? false));
  const codeText = node.textContent;
  const lineCount = Math.max(1, codeText.split('\n').length);

  const detectedLang =
    normalizeLanguage(rawLang) === 'auto' ? detectCodeLanguage(codeText) : normalizeLanguage(rawLang);

  const onToast = extension.options.onToast as ((msg: string) => void) | undefined;

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(codeText);
      setCopied(true);
      onToast?.('Code copied to clipboard');
    } catch {
      onToast?.('Failed to copy code');
    }
  }, [codeText, onToast]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(t);
  }, [copied]);

  return (
    <NodeViewWrapper className="mynotes-codeblock my-4 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-code)] shadow-xs">
      <div
        contentEditable={false}
        className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-code-header)] px-3 py-1.5 text-xs select-none"
      >
        <div className="flex items-center gap-2">
          <select
            aria-label="Code block language"
            value={rawLang || 'auto'}
            onChange={(e) => {
              if (e.target.value !== (rawLang || 'auto')) {
                updateAttributes({ language: e.target.value });
              }
            }}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
          >
            {SUPPORTED_LANGUAGES.map((lang) => (
              <option key={lang.id} value={lang.id}>
                {lang.id === 'auto' ? `Auto (${detectedLang})` : lang.label}
              </option>
            ))}
          </select>
          <span className="font-mono text-[11px] text-[var(--text-muted)]">
            {lineCount} {lineCount === 1 ? 'line' : 'lines'}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setShowLineNumbers((prev) => !prev)}
            title="Toggle line numbers"
            aria-pressed={showLineNumbers}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
              showLineNumbers
                ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Hash className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Lines</span>
          </button>

          <button
            type="button"
            onClick={() => setWordWrap((prev) => !prev)}
            title="Toggle word wrap"
            aria-pressed={wordWrap}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
              wordWrap
                ? 'bg-[var(--surface-active)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <WrapText className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Wrap</span>
          </button>

          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-500" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      </div>

      <div className="relative flex overflow-x-auto font-mono text-[13px] leading-[1.65]">
        {showLineNumbers && (
          <div
            aria-hidden="true"
            contentEditable={false}
            className="flex shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--surface-code-header)]/50 px-3 py-3 text-right text-[12px] leading-[1.65] text-[var(--text-muted)] select-none"
          >
            {Array.from({ length: lineCount }, (_, idx) => (
              <span key={idx}>{idx + 1}</span>
            ))}
          </div>
        )}
        <pre
          className={`m-0 flex-1 p-3 font-mono text-[13px] leading-[1.65] ${
            wordWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
          }`}
        >
          <NodeViewContent as="code" className="block min-w-full outline-none" />
        </pre>
      </div>
    </NodeViewWrapper>
  );
}

export interface ShikiCodeBlockOptions {
  onToast?: (msg: string) => void;
}

export const ShikiCodeBlock = CodeBlock.extend<ShikiCodeBlockOptions>({
  addOptions() {
    return {
      ...this.parent?.(),
      onToast: undefined,
    };
  },

  addAttributes() {
    return {
      ...this.parent?.(),
      language: {
        default: 'auto',
      },
      showLineNumbers: {
        default: true,
      },
      wordWrap: {
        default: false,
      },
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockView);
  },

  addProseMirrorPlugins() {
    return [...(this.parent?.() ?? []), createShikiProseMirrorPlugin()];
  },
});
