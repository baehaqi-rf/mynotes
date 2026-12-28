/**
 * Sanitizes raw user search input into a safe SQLite FTS5 MATCH query.
 * Prevents syntax errors on special characters like C++, foo-bar, array[0], quotes, colons, etc.
 * Wraps each token in double quotes with prefix wildcard ("token"*).
 */
export function sanitizeFts5Query(raw: string): string {
  const cleaned = raw
    // Strip ASCII control characters
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .trim();

  if (!cleaned) {
    return '';
  }

  // Split by whitespace into discrete tokens and limit token count for query safety
  const tokens = cleaned
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .slice(0, 12);

  const sanitizedTokens: string[] = [];
  for (const token of tokens) {
    // Strip characters that can still confuse tokenizers if the entire token is punctuation,
    // while keeping alphanumeric/symbol combinations safely quoted.
    const strippedQuotes = token.replace(/"/g, '""');
    // Skip tokens containing no word/unicode letter/digit characters (e.g. standalone "---" or "***")
    if (!/[\p{L}\p{N}]/u.test(strippedQuotes)) {
      continue;
    }
    sanitizedTokens.push(`"${strippedQuotes}"*`);
  }

  return sanitizedTokens.join(' ');
}
