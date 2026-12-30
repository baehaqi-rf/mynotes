import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

const scrollbarGuardPluginKey = new PluginKey('scrollbar-guard');

/**
 * Returns true when a pointer mousedown lands directly on the native horizontal
 * or vertical scrollbar (thumb, track, or arrow buttons) of a scrollable element
 * inside ProseMirror (e.g. `.tableWrapper` on wide tables).
 *
 * Without this guard, `prosemirror-view` calls `event.preventDefault()` on mousedown
 * whenever `posAtCoords` resolves to a nearby cell, which cancels native scrollbar
 * clicks/drags and snaps the horizontal scroll position back to the active cell.
 */
export function isNativeScrollbarHit(
  target: EventTarget | null,
  event: Pick<MouseEvent, 'clientX' | 'clientY'>,
  rootBoundary?: HTMLElement | null,
): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  let el: HTMLElement | null = target;
  while (el && el !== rootBoundary) {
    const hasHorizontalScrollbar = el.scrollWidth > el.clientWidth + 1;
    const hasVerticalScrollbar = el.scrollHeight > el.clientHeight + 1;

    if (hasHorizontalScrollbar || hasVerticalScrollbar) {
      const rect = el.getBoundingClientRect();
      const insideOuterX = event.clientX >= rect.left - 1 && event.clientX <= rect.right + 1;
      const insideOuterY = event.clientY >= rect.top - 1 && event.clientY <= rect.bottom + 1;

      if (insideOuterX && insideOuterY) {
        if (hasHorizontalScrollbar) {
          const innerBottom = rect.top + el.clientTop + el.clientHeight;
          // 1px tolerance absorbs sub-pixel rounding on 110%/125%/150% display scaling
          if (event.clientY >= innerBottom - 1 && event.clientY <= rect.bottom + 1) {
            return true;
          }
        }
        if (hasVerticalScrollbar) {
          const innerRight = rect.left + el.clientLeft + el.clientWidth;
          if (event.clientX >= innerRight - 1 && event.clientX <= rect.right + 1) {
            return true;
          }
        }
      }
    }

    // Only check the clicked element itself if it's a scrollable container; stop if we hit a cell/text node
    if (el === target) {
      break;
    }
    el = el.parentElement;
  }

  return false;
}

export const ScrollbarGuardExtension = Extension.create({
  name: 'scrollbarGuard',
  // Run ahead of prosemirror-tables columnResizing / tableEditing and core MouseDown
  priority: 1000,

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: scrollbarGuardPluginKey,
        props: {
          handleDOMEvents: {
            mousedown(view, event) {
              if (event.button !== 0) return false;
              if (isNativeScrollbarHit(event.target, event, view.dom)) {
                // Return true WITHOUT calling preventDefault() so the browser handles
                // native scrollbar arrow clicks, track jumps, and thumb drags cleanly.
                return true;
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});
