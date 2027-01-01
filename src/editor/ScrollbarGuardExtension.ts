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
  if (!(target instanceof HTMLElement) || target === rootBoundary) {
    return false;
  }

  const el = target;
  const style = typeof window !== 'undefined' ? window.getComputedStyle(el) : null;
  const allowX =
    !style || style.overflowX === '' || style.overflowX === 'auto' || style.overflowX === 'scroll';
  const allowY =
    !style || style.overflowY === '' || style.overflowY === 'auto' || style.overflowY === 'scroll';

  const hasHorizontalScrollbar = allowX && el.scrollWidth > el.clientWidth + 1;
  const hasVerticalScrollbar = allowY && el.scrollHeight > el.clientHeight + 1;
  if (!hasHorizontalScrollbar && !hasVerticalScrollbar) {
    return false;
  }

  const rect = el.getBoundingClientRect();
  const insideOuterX = event.clientX >= rect.left - 1 && event.clientX <= rect.right + 1;
  const insideOuterY = event.clientY >= rect.top - 1 && event.clientY <= rect.bottom + 1;
  if (!insideOuterX || !insideOuterY) {
    return false;
  }

  if (hasHorizontalScrollbar) {
    const innerBottom = rect.top + el.clientTop + el.clientHeight;
    const classicBarHeight = rect.bottom - innerBottom;
    // Classic scrollbars occupy space below innerBottom; overlay scrollbars (macOS/mobile)
    // float inside the bottom ~12px band of the scrollable container.
    const isOverlayBar = classicBarHeight < 4;
    const hitTop = isOverlayBar ? rect.bottom - 12 : innerBottom - 1;
    if (event.clientY >= hitTop && event.clientY <= rect.bottom + 1) {
      return true;
    }
  }

  if (hasVerticalScrollbar) {
    const innerRight = rect.left + el.clientLeft + el.clientWidth;
    const classicBarWidth = rect.right - innerRight;
    const isOverlayBar = classicBarWidth < 4;
    const hitLeft = isOverlayBar ? rect.right - 12 : innerRight - 1;
    if (event.clientX >= hitLeft && event.clientX <= rect.right + 1) {
      return true;
    }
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
