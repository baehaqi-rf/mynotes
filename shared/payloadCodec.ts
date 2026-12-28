/**
 * Shared transport codec for note create/update payloads.
 *
 * Compresses note JSON payloads using Web Standard `CompressionStream('gzip')` + Base64
 * (with graceful plain-Base64 fallback when CompressionStream is unavailable).
 *
 * Why this exists:
 * 1. Shrinks large pasted documents/source code (which include both `content_json` and
 *    `content_md`) by ~75–85% over the wire.
 * 2. Prevents corporate HTTP proxies / WAF / DLP filters from falsely blocking raw
 *    JavaScript, HTML, or SQL snippets inside note bodies with 403 / 302 redirects.
 */

export const MAX_DECODED_PAYLOAD_BYTES = 4 * 1024 * 1024; // 4 MB uncompressed safety cap
export const MAX_ENCODED_BASE64_LENGTH = 6 * 1024 * 1024; // ~4.5 MB raw bytes cap

export interface EncodedPayloadEnvelope {
  encoding: 'gzip+base64' | 'base64';
  encoded_payload: string;
}

export class PayloadTooLargeError extends Error {
  constructor(message = 'Payload exceeds maximum allowed size') {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

export class InvalidEncodedPayloadError extends Error {
  constructor(message = 'Invalid encoded request payload') {
    super(message);
    this.name = 'InvalidEncodedPayloadError';
  }
}

function concatBytes(chunks: Uint8Array[], totalLength: number): Uint8Array {
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000; // 32 KB chunks avoid call-stack overflow on large buffers
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE);
    parts.push(String.fromCharCode(...chunk));
  }
  return btoa(parts.join(''));
}

export function base64ToBytes(base64: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new InvalidEncodedPayloadError('Malformed base64 payload');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function readStreamWithLimit(
  readable: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel('Payload exceeds maximum allowed decoded size');
          throw new PayloadTooLargeError(
            `Note payload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`,
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks, total);
}

function estimateBase64DecodedBytes(base64: string): number {
  let nonWs = 0;
  let lastNonWs = 0;
  let prevNonWs = 0;
  for (let i = 0; i < base64.length; i++) {
    const code = base64.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11) {
      continue;
    }
    nonWs++;
    prevNonWs = lastNonWs;
    lastNonWs = code;
  }
  if (nonWs === 0) return 0;
  let padding = 0;
  if (lastNonWs === 61) padding++;
  if (prevNonWs === 61) padding++;
  return Math.max(0, Math.floor((nonWs * 3) / 4) - padding);
}

async function runTransformStream(
  input: Uint8Array,
  stream: CompressionStream | DecompressionStream,
  maxOutputBytes: number,
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  let writeFailed = false;
  let writeErr: unknown;
  // Write concurrently while reading to avoid TransformStream backpressure deadlocks on large inputs.
  const writeTask = (async () => {
    try {
      await writer.write(input as unknown as BufferSource);
      await writer.close();
    } catch (err: unknown) {
      writeFailed = true;
      writeErr = err;
    } finally {
      writer.releaseLock();
    }
  })();

  let output: Uint8Array;
  try {
    output = await readStreamWithLimit(stream.readable, maxOutputBytes);
  } catch (readErr) {
    await writeTask;
    throw readErr;
  }

  await writeTask;
  if (writeFailed) {
    throw writeErr;
  }
  return output;
}

export function isEncodedPayloadEnvelope(value: unknown): value is EncodedPayloadEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.encoding === 'gzip+base64' || candidate.encoding === 'base64') &&
    typeof candidate.encoded_payload === 'string'
  );
}

/**
 * Encodes an object payload into a compact opaque transport envelope.
 */
export async function encodeTransportPayload<T extends object>(
  payload: T,
  options?: { forcePlainBase64?: boolean },
): Promise<EncodedPayloadEnvelope> {
  const utf8 = new TextEncoder().encode(JSON.stringify(payload));
  if (utf8.byteLength > MAX_DECODED_PAYLOAD_BYTES) {
    throw new PayloadTooLargeError(
      `Note payload exceeds ${Math.round(MAX_DECODED_PAYLOAD_BYTES / (1024 * 1024))} MB limit`,
    );
  }

  if (!options?.forcePlainBase64 && typeof CompressionStream !== 'undefined') {
    try {
      const compressed = await runTransformStream(
        utf8,
        new CompressionStream('gzip'),
        MAX_DECODED_PAYLOAD_BYTES,
      );
      return {
        encoding: 'gzip+base64',
        encoded_payload: bytesToBase64(compressed),
      };
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        throw err;
      }
      // Fall back to plain base64 if CompressionStream fails in a constrained runtime
    }
  }

  return {
    encoding: 'base64',
    encoded_payload: bytesToBase64(utf8),
  };
}

/**
 * Decodes either an opaque `EncodedPayloadEnvelope` or passes through a plain JSON object
 * transparently for full backward compatibility with direct API / MCP callers.
 */
export async function decodeTransportPayload<T extends object>(
  rawBody: unknown,
  maxDecodedBytes = MAX_DECODED_PAYLOAD_BYTES,
): Promise<T> {
  if (!isEncodedPayloadEnvelope(rawBody)) {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new InvalidEncodedPayloadError('Expected JSON object body');
    }
    return rawBody as T;
  }

  if (rawBody.encoded_payload.length > MAX_ENCODED_BASE64_LENGTH) {
    throw new PayloadTooLargeError('Encoded note payload exceeds maximum allowed size');
  }

  if (rawBody.encoding === 'base64') {
    const estimatedBytes = estimateBase64DecodedBytes(rawBody.encoded_payload);
    if (estimatedBytes > maxDecodedBytes) {
      throw new PayloadTooLargeError(
        `Note payload exceeds ${Math.round(maxDecodedBytes / (1024 * 1024))} MB limit`,
      );
    }
  }

  const rawBytes = base64ToBytes(rawBody.encoded_payload);
  let plainBytes: Uint8Array;

  if (rawBody.encoding === 'gzip+base64') {
    if (typeof DecompressionStream === 'undefined') {
      throw new InvalidEncodedPayloadError('Server runtime does not support gzip decompression');
    }
    try {
      plainBytes = await runTransformStream(
        rawBytes,
        new DecompressionStream('gzip'),
        maxDecodedBytes,
      );
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        throw err;
      }
      throw new InvalidEncodedPayloadError('Failed to decompress gzip note payload');
    }
  } else {
    if (rawBytes.byteLength > maxDecodedBytes) {
      throw new PayloadTooLargeError(
        `Note payload exceeds ${Math.round(maxDecodedBytes / (1024 * 1024))} MB limit`,
      );
    }
    plainBytes = rawBytes;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plainBytes));
  } catch {
    throw new InvalidEncodedPayloadError('Decoded payload is not valid JSON');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidEncodedPayloadError('Decoded payload must be a JSON object');
  }

  return parsed as T;
}
