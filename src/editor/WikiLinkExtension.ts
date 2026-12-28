import { InputRule, mergeAttributes, Node } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

export interface WikiLinkHoverPayload {
  target: string;
  alias: string | null;
  noteId: string | null;
  rect: DOMRect;
}

export interface WikiLinkOptions {
  onNavigate?: (target: string, noteId: string | null) => void;
  onHover?: (payload: WikiLinkHoverPayload | null) => void;
  isResolved?: (target: string, noteId: string | null) => boolean;
}

export const wikiLinkResolutionPluginKey = new PluginKey('wikiLinkResolution');

const WIKILINK_INPUT_REGEX = /\[\[([^\[\]\r\n|]+?)(?:\|([^\[\]\r\n]+?))?\]\]$/;

function buildWikiLinkDecorations(doc: ProseMirrorNode, options: WikiLinkOptions): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'wikiLink') return;
    const target = String(node.attrs.target ?? '').trim();
    const noteId = typeof node.attrs.noteId === 'string' ? node.attrs.noteId : null;
    const resolved = options.isResolved ? options.isResolved(target, noteId) : true;
    decorations.push(
      Decoration.node(
        pos,
        pos + node.nodeSize,
        resolved
          ? { 'data-resolved': 'true' }
          : { 'data-resolved': 'false', class: 'wiki-link-ghost' },
      ),
    );
  });
  return DecorationSet.create(doc, decorations);
}

function getWikiLinkElement(target: EventTarget | null): HTMLElement | null {
  return (target as HTMLElement | null)?.closest?.(
    'span[data-type="wiki-link"]',
  ) as HTMLElement | null;
}

function emitHoverForElement(el: HTMLElement, onHover?: WikiLinkOptions['onHover']): boolean {
  const target = el.getAttribute('data-target') || '';
  if (!target || !onHover) return false;
  const alias = el.getAttribute('data-alias') || null;
  const noteId = el.getAttribute('data-note-id') || null;
  onHover({
    target,
    alias,
    noteId,
    rect: el.getBoundingClientRect(),
  });
  return false;
}

export const WikiLinkNode = Node.create<WikiLinkOptions>({
  name: 'wikiLink',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addOptions() {
    return {
      onNavigate: undefined,
      onHover: undefined,
      isResolved: undefined,
    };
  },

  addAttributes() {
    return {
      target: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-target') || el.textContent?.trim() || '',
        renderHTML: (attrs) => ({ 'data-target': String(attrs.target ?? '') }),
      },
      alias: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-alias') || null,
        renderHTML: (attrs) => (attrs.alias ? { 'data-alias': String(attrs.alias) } : {}),
      },
      noteId: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-note-id') || null,
        renderHTML: (attrs) => (attrs.noteId ? { 'data-note-id': String(attrs.noteId) } : {}),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="wiki-link"]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const target = String(node.attrs.target ?? '').trim();
    const alias =
      typeof node.attrs.alias === 'string' && node.attrs.alias.trim()
        ? node.attrs.alias.trim()
        : null;
    const label = alias || target;

    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'wiki-link',
        class: 'wiki-link-chip',
        role: 'link',
        tabindex: '0',
      }),
      label,
    ];
  },

  addInputRules() {
    return [
      new InputRule({
        find: WIKILINK_INPUT_REGEX,
        handler: ({ state, range, match }) => {
          const $from = state.doc.resolve(range.from);
          // Strictly skip inside code blocks or inline code marks so source code like arr[[0]] is untouched
          for (let d = $from.depth; d > 0; d--) {
            if ($from.node(d).type.name === 'codeBlock') return null;
          }
          const codeMark = state.schema.marks.code;
          if (codeMark && range.from < range.to && state.doc.rangeHasMark(range.from, range.to, codeMark)) {
            return null;
          }

          const target = match[1]?.trim();
          const alias = match[2]?.trim() || null;
          if (!target) return null;

          const node = this.type.create({ target, alias, noteId: null });
          state.tr.replaceWith(range.from, range.to, node);
        },
      }),
    ];
  },

  addProseMirrorPlugins() {
    const options = this.options;
    const handleNavigateFromElement = (el: HTMLElement, event: Event) => {
      const target = el.getAttribute('data-target') || '';
      const noteId = el.getAttribute('data-note-id') || null;
      if (target && options.onNavigate) {
        event.preventDefault();
        event.stopPropagation();
        options.onHover?.(null);
        options.onNavigate(target, noteId);
        return true;
      }
      return false;
    };

    return [
      new Plugin<DecorationSet>({
        key: wikiLinkResolutionPluginKey,
        state: {
          init(_config, state) {
            return buildWikiLinkDecorations(state.doc, options);
          },
          apply(tr, oldSet, _oldState, newState) {
            if (tr.docChanged || tr.getMeta(wikiLinkResolutionPluginKey)) {
              return buildWikiLinkDecorations(newState.doc, options);
            }
            return oldSet;
          },
        },
        props: {
          decorations(state) {
            return wikiLinkResolutionPluginKey.getState(state);
          },
        },
      }),
      new Plugin({
        key: new PluginKey('wikiLinkInteraction'),
        props: {
          handleDOMEvents: {
            click: (_view, event) => {
              const el = getWikiLinkElement(event.target);
              if (!el) return false;
              return handleNavigateFromElement(el, event);
            },
            keydown: (_view, event) => {
              const el = getWikiLinkElement(event.target);
              if (!el) return false;
              if (event.key === 'Escape') {
                options.onHover?.(null);
                return false;
              }
              if (event.key !== 'Enter' && event.key !== ' ') return false;
              return handleNavigateFromElement(el, event);
            },
            mouseover: (_view, event) => {
              const el = getWikiLinkElement(event.target);
              if (!el) return false;
              return emitHoverForElement(el, options.onHover);
            },
            mouseout: (_view, event) => {
              const el = getWikiLinkElement(event.target);
              if (el && options.onHover) {
                if (el.contains(event.relatedTarget as globalThis.Node | null)) return false;
                options.onHover(null);
              }
              return false;
            },
            focusin: (_view, event) => {
              const el = getWikiLinkElement(event.target);
              if (!el) return false;
              return emitHoverForElement(el, options.onHover);
            },
            focusout: (_view, event) => {
              const el = getWikiLinkElement(event.target);
              if (el && options.onHover) {
                if (el.contains(event.relatedTarget as globalThis.Node | null)) return false;
                options.onHover(null);
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});
