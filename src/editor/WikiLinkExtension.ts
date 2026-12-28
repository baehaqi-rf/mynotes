import { InputRule, mergeAttributes, Node } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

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

const WIKILINK_INPUT_REGEX = /\[\[([^\[\]\r\n|]+?)(?:\|([^\[\]\r\n]+?))?\]\]$/;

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
    const alias = typeof node.attrs.alias === 'string' && node.attrs.alias.trim()
      ? node.attrs.alias.trim()
      : null;
    const noteId = typeof node.attrs.noteId === 'string' ? node.attrs.noteId : null;
    const resolved = this.options.isResolved ? this.options.isResolved(target, noteId) : true;
    const label = alias || target;

    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'wiki-link',
        'data-resolved': resolved ? 'true' : 'false',
        class: `wiki-link-chip${resolved ? '' : ' wiki-link-ghost'}`,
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
          if ($from.marks().some((m) => m.type.name === 'code')) {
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
    return [
      new Plugin({
        key: new PluginKey('wikiLinkInteraction'),
        props: {
          handleDOMEvents: {
            click: (_view, event) => {
              const el = (event.target as HTMLElement | null)?.closest?.(
                'span[data-type="wiki-link"]',
              ) as HTMLElement | null;
              if (!el) return false;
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
            },
            mouseover: (_view, event) => {
              const el = (event.target as HTMLElement | null)?.closest?.(
                'span[data-type="wiki-link"]',
              ) as HTMLElement | null;
              if (!el) return false;
              const target = el.getAttribute('data-target') || '';
              if (!target || !options.onHover) return false;
              const alias = el.getAttribute('data-alias') || null;
              const noteId = el.getAttribute('data-note-id') || null;
              options.onHover({
                target,
                alias,
                noteId,
                rect: el.getBoundingClientRect(),
              });
              return false;
            },
            mouseout: (_view, event) => {
              const el = (event.target as HTMLElement | null)?.closest?.(
                'span[data-type="wiki-link"]',
              );
              if (el && options.onHover) {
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
