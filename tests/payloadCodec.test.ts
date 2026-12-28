import { describe, expect, it } from 'vitest';
import {
  decodeTransportPayload,
  encodeTransportPayload,
  InvalidEncodedPayloadError,
  PayloadTooLargeError,
} from '../shared/payloadCodec';

function buildLargeJsNotePayload() {
  const jsLines: string[] = [
    'window.CHNA = { initialized: false, timers: [] };',
    "document.addEventListener('DOMContentLoaded', () => {",
    '  const items = document.querySelectorAll("[data-widget]");',
    '  setInterval(() => { console.log(items.length); }, 5000);',
  ];
  for (let i = 0; i < 270; i++) {
    jsLines.push(
      `  function handleWidget_${i}(el) { el.innerHTML = '<span>Row ' + ${i} + '</span>'; return fetch('/api/v1/item/${i}'); }`,
    );
  }
  jsLines.push('});');
  const code = jsLines.join('\n');

  const contentMd = `\`\`\`js\n${code}\n\`\`\``;
  const contentJson = JSON.stringify({
    type: 'doc',
    content: [
      {
        type: 'codeBlock',
        attrs: { language: 'javascript' },
        content: [{ type: 'text', text: code }],
      },
    ],
  });

  return {
    title: 'app.js',
    folder_id: 'folder-js',
    content_json: contentJson,
    content_md: contentMd,
    tags: ['js', 'rpa'],
    is_pinned: false,
    version: 4,
  };
}

describe('shared/payloadCodec', () => {
  it('compresses large 274-line JS code payloads with gzip+base64 and strips plaintext signatures on the wire', async () => {
    const original = buildLargeJsNotePayload();
    const rawWire = JSON.stringify(original);

    const envelope = await encodeTransportPayload(original);
    expect(envelope.encoding).toBe('gzip+base64');

    const encodedWire = JSON.stringify(envelope);
    // Significant compression ratio (gzip eliminates JSON/Markdown duplication + code repetition)
    expect(encodedWire.length).toBeLessThan(rawWire.length * 0.35);

    // No raw JS / HTML / DOM patterns exposed to naive proxy/WAF body regexes
    expect(encodedWire).not.toContain('DOMContentLoaded');
    expect(encodedWire).not.toContain('innerHTML');
    expect(encodedWire).not.toContain('querySelectorAll');
    expect(encodedWire).not.toContain('<span>');

    const decoded = await decodeTransportPayload<typeof original>(envelope);
    expect(decoded).toEqual(original);
  });

  it('roundtrips plain base64 fallback envelope accurately', async () => {
    const original = { title: 'Fallback note — こんにちは', content_md: 'Hello 🌍', version: 2 };
    const envelope = await encodeTransportPayload(original, { forcePlainBase64: true });
    expect(envelope.encoding).toBe('base64');

    const decoded = await decodeTransportPayload<typeof original>(envelope);
    expect(decoded).toEqual(original);
  });

  it('passes through plain JSON objects unchanged for backward compatibility', async () => {
    const plain = { title: 'Plain API caller', content_md: '# Hello', version: 1 };
    const decoded = await decodeTransportPayload<typeof plain>(plain);
    expect(decoded).toEqual(plain);
  });

  it('rejects decompressed payloads exceeding the safety byte limit (anti-gzip-bomb)', async () => {
    // Highly compressible repeated text (100 KB compresses to < 300 bytes)
    const large = { title: 'Big', content_md: 'A'.repeat(100_000) };
    const envelope = await encodeTransportPayload(large);
    expect(envelope.encoded_payload.length).toBeLessThan(1000);

    await expect(decodeTransportPayload(envelope, 10_000)).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
  });

  it('rejects malformed base64 and corrupted gzip envelopes with InvalidEncodedPayloadError', async () => {
    await expect(
      decodeTransportPayload({ encoding: 'base64', encoded_payload: '%%%not-base64%%%' }),
    ).rejects.toBeInstanceOf(InvalidEncodedPayloadError);

    await expect(
      decodeTransportPayload({ encoding: 'gzip+base64', encoded_payload: btoa('not gzip data') }),
    ).rejects.toBeInstanceOf(InvalidEncodedPayloadError);
  });

  it('rejects oversized payloads upfront in encodeTransportPayload without falling back to base64 (P1-18)', async () => {
    const huge = { title: 'Too Big', content_md: 'X'.repeat(4 * 1024 * 1024 + 1024) };
    await expect(encodeTransportPayload(huge)).rejects.toBeInstanceOf(PayloadTooLargeError);
    await expect(encodeTransportPayload(huge, { forcePlainBase64: true })).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
  });

  it('rejects oversized plain base64 payloads before decoding via estimated byte length (P2-10)', async () => {
    const payload = { title: 'Plain', content_md: 'B'.repeat(20_000) };
    const envelope = await encodeTransportPayload(payload, { forcePlainBase64: true });
    // Fails even when string is well below MAX_ENCODED_BASE64_LENGTH
    await expect(decodeTransportPayload(envelope, 5_000)).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );

    // Also verifies invalid garbage string exceeding limit throws PayloadTooLargeError before atob()
    await expect(
      decodeTransportPayload({ encoding: 'base64', encoded_payload: '%'.repeat(16_000) }, 5_000),
    ).rejects.toBeInstanceOf(PayloadTooLargeError);
  });
});
