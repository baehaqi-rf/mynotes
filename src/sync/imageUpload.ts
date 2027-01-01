import { db } from '@/db/dexie';
import { ApiError, apiClient, SessionExpiredError } from '@/sync/apiClient';
import { syncEngine } from '@/sync/syncEngine';

const MAX_IMAGE_DIMENSION = 2048;
const WEBP_QUALITY = 0.84;

const pendingBlobPreviewUrls = new Map<string, string>();

/**
 * Compresses an image File/Blob to WebP using OffscreenCanvas (with HTMLCanvasElement fallback).
 * Prevents storing heavy uncompressed PNG/JPEG or base64 strings inside D1.
 */
export async function compressImageToWebP(file: Blob): Promise<{ blob: Blob; ext: string }> {
  // Already small WebP or SVG — pass through cleanly
  if (file.type === 'image/webp' && file.size < 300 * 1024) {
    return { blob: file, ext: 'webp' };
  }

  try {
    const bitmap = await createImageBitmap(file);
    let { width, height } = bitmap;

    if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
      const scale = Math.min(MAX_IMAGE_DIMENSION / width, MAX_IMAGE_DIMENSION / height);
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
    }

    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(bitmap, 0, 0, width, height);
        bitmap.close();
        const webpBlob = await canvas.convertToBlob({
          type: 'image/webp',
          quality: WEBP_QUALITY,
        });
        if (webpBlob.type === 'image/webp') {
          return { blob: webpBlob, ext: 'webp' };
        }
      }
    }

    // Fallback to HTMLCanvasElement if OffscreenCanvas or WebP encode is unavailable
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(bitmap, 0, 0, width, height);
      bitmap.close();
      const webpBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/webp', WEBP_QUALITY),
      );
      if (webpBlob) {
        return { blob: webpBlob, ext: 'webp' };
      }
    }
    bitmap.close();
  } catch {
    // Fall back to original blob if image decoding fails
  }

  return { blob: file, ext: file.type.split('/')[1] || 'bin' };
}

export function getPendingBlobPreviewUrl(pendingUrl: string): string | null {
  if (!pendingUrl.startsWith('pending-blob://')) return null;
  const id = pendingUrl.slice('pending-blob://'.length);
  return pendingBlobPreviewUrls.get(id) ?? null;
}

export async function resolvePendingBlobPreview(blobId: string): Promise<string | null> {
  const existing = pendingBlobPreviewUrls.get(blobId);
  if (existing) return existing;
  const record = await db.pending_blobs.get(blobId);
  if (!record) return null;
  const objectUrl = URL.createObjectURL(record.blob);
  pendingBlobPreviewUrls.set(blobId, objectUrl);
  return objectUrl;
}

export function revokePendingBlobPreview(blobId: string): void {
  const existing = pendingBlobPreviewUrls.get(blobId);
  if (existing) {
    URL.revokeObjectURL(existing);
    pendingBlobPreviewUrls.delete(blobId);
  }
}

export function revokeAllPendingBlobPreviews(): void {
  for (const url of pendingBlobPreviewUrls.values()) {
    URL.revokeObjectURL(url);
  }
  pendingBlobPreviewUrls.clear();
}

/**
 * Uploads an image directly to R2 via /api/attachments (after WebP compression).
 * If offline or network fails, queues the compressed WebP blob in IndexedDB `pending_blobs`
 * and returns a `pending-blob://<id>` placeholder so writing continues with zero interruption.
 */
export async function uploadOrQueueImage(
  noteId: string,
  file: Blob,
  originalName = 'pasted-image',
): Promise<{ src: string; previewSrc: string; isPending: boolean }> {
  const { blob: compressed, ext } = await compressImageToWebP(file);
  const baseName = originalName.replace(/\.[^/.]+$/, '') || 'image';
  const fileName = `${baseName}.${ext}`;

  let blockedError: string | null = null;
  if (navigator.onLine) {
    try {
      const uploaded = await apiClient.uploadAttachment(noteId, compressed, fileName);
      return { src: uploaded.url, previewSrc: uploaded.url, isPending: false };
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        // Queue locally so draft is never lost when session expired
      } else if (err instanceof ApiError && err.status === 403) {
        blockedError = err.message;
      }
    }
  }

  const blobId = crypto.randomUUID();
  await db.pending_blobs.put({
    id: blobId,
    note_id: noteId,
    file_name: fileName,
    mime_type: compressed.type || 'image/webp',
    blob: compressed,
    created_at: Date.now(),
  });

  if (blockedError) {
    syncEngine.markAttachmentBlocked(blobId, blockedError);
  } else {
    void syncEngine.refreshPendingCount();
  }

  const previewUrl = URL.createObjectURL(compressed);
  pendingBlobPreviewUrls.set(blobId, previewUrl);

  return {
    src: `pending-blob://${blobId}`,
    previewSrc: previewUrl,
    isPending: true,
  };
}

/**
 * Converts a data:image/... URI into a Blob so pasted base64 images are uploaded to R2
 * instead of violating the D1 2 MB row limit.
 */
export function dataUriToBlob(dataUri: string): Blob | null {
  try {
    const [header, base64] = dataUri.split(',');
    if (!header || !base64) return null;
    const mimeMatch = header.match(/data:([^;]+);base64/i);
    const mime = mimeMatch?.[1] || 'image/png';
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  } catch {
    return null;
  }
}
