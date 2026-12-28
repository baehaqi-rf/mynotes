const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const SIGNIFICANT_CHANGE_RATIO = 0.2;
export const MAX_REVISIONS_PER_NOTE = 10;

export interface LastRevisionMeta {
  created_at: number;
  content_md: string;
  title: string;
}

/**
 * Determines whether a new micro-versioning snapshot should be created:
 * - Always create if no previous revision exists
 * - Create if > 15 minutes have elapsed since the last revision
 * - Create if character delta exceeds 20% relative to previous revision
 */
export function shouldCreateRevision(
  lastRevision: LastRevisionMeta | null,
  nextContentMd: string,
  nextTitle: string,
  nowMs: number,
): boolean {
  if (!lastRevision) {
    return true;
  }

  if (nowMs - lastRevision.created_at > FIFTEEN_MINUTES_MS) {
    return true;
  }

  const prevText = `${lastRevision.title}\n${lastRevision.content_md}`;
  const nextText = `${nextTitle}\n${nextContentMd}`;

  if (prevText === nextText) {
    return false;
  }

  const maxLen = Math.max(prevText.length, nextText.length, 1);
  const diffLen = estimateCharDelta(prevText, nextText);
  return diffLen / maxLen > SIGNIFICANT_CHANGE_RATIO;
}

/**
 * Lightweight O(N) character-level delta estimator safe for Edge Workers on 10k+ word docs.
 */
export function estimateCharDelta(a: string, b: string): number {
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)
  ) {
    suffix++;
  }

  const changedA = a.length - prefix - suffix;
  const changedB = b.length - prefix - suffix;
  return Math.max(changedA, changedB);
}
