// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { isNativeScrollbarHit } from '../src/editor/ScrollbarGuardExtension';

function makeScrollableDiv({
  left = 100,
  top = 100,
  width = 800,
  height = 400,
  clientTop = 1,
  clientLeft = 1,
  clientWidth = 798,
  clientHeight = 384, // 14px horizontal scrollbar at bottom
  scrollWidth = 5280,
  scrollHeight = 384,
} = {}): HTMLDivElement {
  const el = document.createElement('div');
  el.className = 'tableWrapper';
  el.getBoundingClientRect = () =>
    ({
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      x: left,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;
  Object.defineProperties(el, {
    clientTop: { value: clientTop },
    clientLeft: { value: clientLeft },
    clientWidth: { value: clientWidth },
    clientHeight: { value: clientHeight },
    scrollWidth: { value: scrollWidth },
    scrollHeight: { value: scrollHeight },
  });
  return el;
}

describe('isNativeScrollbarHit', () => {
  it('returns true when clicking horizontal scrollbar thumb, track, or arrow buttons on .tableWrapper', () => {
    const wrapper = makeScrollableDiv();
    // innerBottom = 100 + 1 + 384 = 485, outer bottom = 500
    expect(isNativeScrollbarHit(wrapper, { clientX: 750, clientY: 492 })).toBe(true);
    // left arrow button
    expect(isNativeScrollbarHit(wrapper, { clientX: 108, clientY: 490 })).toBe(true);
    // right arrow button
    expect(isNativeScrollbarHit(wrapper, { clientX: 892, clientY: 490 })).toBe(true);
    // 1px sub-pixel DPI tolerance
    expect(isNativeScrollbarHit(wrapper, { clientX: 500, clientY: 484 })).toBe(true);
  });

  it('returns false when clicking table cells or content area above the scrollbar', () => {
    const wrapper = makeScrollableDiv();
    expect(isNativeScrollbarHit(wrapper, { clientX: 500, clientY: 300 })).toBe(false);
    expect(isNativeScrollbarHit(wrapper, { clientX: 500, clientY: 470 })).toBe(false);

    const cell = document.createElement('td');
    wrapper.appendChild(cell);
    expect(isNativeScrollbarHit(cell, { clientX: 500, clientY: 492 })).toBe(false);
  });

  it('returns false when container has no horizontal or vertical overflow', () => {
    const wrapper = makeScrollableDiv({
      clientWidth: 798,
      scrollWidth: 798,
      clientHeight: 398,
      scrollHeight: 398,
    });
    expect(isNativeScrollbarHit(wrapper, { clientX: 500, clientY: 498 })).toBe(false);
  });

  it('returns true when clicking vertical scrollbar on an overflowing element', () => {
    const wrapper = makeScrollableDiv({
      clientWidth: 784,
      scrollWidth: 784,
      clientHeight: 398,
      scrollHeight: 1200,
    });
    // innerRight = 100 + 1 + 784 = 885, outer right = 900
    expect(isNativeScrollbarHit(wrapper, { clientX: 892, clientY: 250 })).toBe(true);
    expect(isNativeScrollbarHit(wrapper, { clientX: 850, clientY: 250 })).toBe(false);
  });
});
