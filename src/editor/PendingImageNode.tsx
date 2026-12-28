import { useEffect, useState } from 'react';
import Image from '@tiptap/extension-image';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { CloudOff } from 'lucide-react';
import { getPendingBlobPreviewUrl, resolvePendingBlobPreview } from '@/sync/imageUpload';

function PendingImageView({ node, selected }: NodeViewProps) {
  const src = String(node.attrs.src ?? '');
  const alt = String(node.attrs.alt ?? '');
  const isPending = src.startsWith('pending-blob://');

  const [displaySrc, setDisplaySrc] = useState<string>(() => {
    if (!isPending) return src;
    return getPendingBlobPreviewUrl(src) ?? '';
  });

  useEffect(() => {
    if (!isPending) {
      setDisplaySrc(src);
      return;
    }
    const blobId = src.slice('pending-blob://'.length);
    let active = true;
    void resolvePendingBlobPreview(blobId).then((url) => {
      if (active && url) {
        setDisplaySrc(url);
      }
    });
    return () => {
      active = false;
    };
  }, [isPending, src]);

  return (
    <NodeViewWrapper className="my-4 inline-block max-w-full">
      <figure
        className={`relative inline-block overflow-hidden rounded-xl border transition-all ${
          selected
            ? 'border-[var(--accent)] ring-2 ring-[var(--accent)]/30'
            : 'border-[var(--border-subtle)]'
        }`}
      >
        {displaySrc ? (
          <img
            src={displaySrc}
            alt={alt}
            loading="lazy"
            className="block max-h-[560px] max-w-full object-contain"
          />
        ) : (
          <div className="flex h-36 w-64 items-center justify-center bg-[var(--surface-code)] text-xs text-[var(--text-muted)]">
            Loading offline image…
          </div>
        )}
        {isPending && (
          <figcaption className="absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-full bg-amber-950/85 px-2.5 py-1 text-[11px] font-medium text-amber-200 backdrop-blur-xs">
            <CloudOff className="h-3 w-3" />
            Queued for R2 upload
          </figcaption>
        )}
      </figure>
    </NodeViewWrapper>
  );
}

export const PendingAwareImage = Image.extend({
  addNodeView() {
    return ReactNodeViewRenderer(PendingImageView);
  },
});
