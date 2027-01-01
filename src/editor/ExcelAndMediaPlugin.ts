import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import {
  TABLE_ROW_THRESHOLD,
  parseClipboardTable,
  sanitizePastedDocumentHtml,
} from '@/editor/excelPasteParser';
import { dataUriToBlob, uploadOrQueueImage } from '@/sync/imageUpload';

export interface ExcelAndMediaOptions {
  getNoteId: () => string | null;
  onToast?: (msg: string) => void;
  onMarkdownFileDrop?: (file: File) => void;
}

const excelAndMediaPluginKey = new PluginKey('excel-and-media-paste');

/**
 * Checks whether clipboard HTML has visible text content outside of <img> tags.
 * Used to distinguish an image-only paste from a Word/Docs/web document paste
 * that also places a preview bitmap in `clipboard.items`.
 */
function hasMeaningfulDocumentContent(html: string, plainText: string): boolean {
  if (plainText.trim().length > 0) {
    return true;
  }
  if (!html) return false;
  const stripped = html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<img[^>]*>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .trim();
  return stripped.length > 0;
}

export const ExcelAndMediaExtension = Extension.create<ExcelAndMediaOptions>({
  name: 'excelAndMedia',

  addOptions() {
    return {
      getNoteId: () => null,
      onToast: undefined,
      onMarkdownFileDrop: undefined,
    };
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    const options = this.options;

    const handleImageFile = async (file: File | Blob, fileName: string) => {
      const startNoteId = options.getNoteId();
      if (!startNoteId) return;
      options.onToast?.('Compressing image to WebP…');
      try {
        const result = await uploadOrQueueImage(startNoteId, file, fileName);
        if (editor.isDestroyed || options.getNoteId() !== startNoteId) return;
        editor
          .chain()
          .focus()
          .setImage({
            src: result.src,
            alt: fileName.replace(/\.[^/.]+$/, ''),
          })
          .run();
        options.onToast?.(
          result.isPending
            ? 'Image queued offline (WebP) — will upload to R2 when online'
            : 'Image uploaded as WebP to R2',
        );
      } catch {
        options.onToast?.('Failed to process image');
      }
    };

    /**
     * Preserves the ENTIRE pasted HTML document while converting any embedded
     * base64 `data:image/...` URIs into WebP attachments (R2 or offline queue).
     */
    const handleRichDocumentWithEmbeddedImages = async (rawHtml: string) => {
      const startNoteId = options.getNoteId();
      const cleanedHtml = sanitizePastedDocumentHtml(rawHtml);
      const doc = new DOMParser().parseFromString(cleanedHtml, 'text/html');
      const dataImages = Array.from(doc.body.querySelectorAll('img')).filter((img) =>
        /^data:image\//i.test(img.getAttribute('src') ?? ''),
      );

      let uploadedCount = 0;
      if (dataImages.length > 0 && startNoteId) {
        options.onToast?.(`Processing ${dataImages.length} embedded image(s) to WebP…`);
        for (let i = 0; i < dataImages.length; i++) {
          if (editor.isDestroyed || options.getNoteId() !== startNoteId) return;
          const img = dataImages[i];
          const src = img.getAttribute('src') ?? '';
          const blob = dataUriToBlob(src);
          if (!blob) {
            img.remove();
            continue;
          }
          try {
            const alt = (img.getAttribute('alt') || `pasted-image-${i + 1}`).trim();
            const result = await uploadOrQueueImage(startNoteId, blob, `${alt}.png`);
            img.setAttribute('src', result.src);
            uploadedCount++;
          } catch {
            // Strip failed base64 image so D1 base64 guard never rejects the note
            img.remove();
          }
        }
      } else {
        // Strip base64 images if no active noteId
        dataImages.forEach((img) => img.remove());
      }

      if (editor.isDestroyed || options.getNoteId() !== startNoteId) return;

      editor
        .chain()
        .focus()
        .insertContent(doc.body.innerHTML, { parseOptions: { preserveWhitespace: false } })
        .run();

      if (uploadedCount > 0) {
        options.onToast?.(`Pasted document with ${uploadedCount} image(s) converted to WebP`);
      }
    };

    const handleSpreadsheetFile = async (file: File) => {
      const startNoteId = options.getNoteId();
      try {
        const { parseCsvText, parseXlsxArrayBuffer } = await import('@/editor/xlsxParser');
        const lower = file.name.toLowerCase();
        const payload = lower.endsWith('.csv')
          ? parseCsvText(await file.text(), file.name)
          : parseXlsxArrayBuffer(await file.arrayBuffer(), file.name);

        if (editor.isDestroyed || options.getNoteId() !== startNoteId) return;

        editor
          .chain()
          .focus()
          .insertContent([
            {
              type: 'dataGrid',
              attrs: {
                title: payload.title || file.name,
                columns: payload.columns,
                rows: payload.rows,
              },
            },
            { type: 'paragraph' },
          ])
          .run();

        options.onToast?.(
          `Imported ${file.name} (${payload.rows.length.toLocaleString()} rows) into Virtualized Data Grid`,
        );
      } catch (err) {
        options.onToast?.(
          `Failed to import ${file.name}: ${err instanceof Error ? err.message : 'invalid file'}`,
        );
      }
    };

    return [
      new Plugin({
        key: excelAndMediaPluginKey,
        props: {
          handlePaste(_view, event) {
            const clipboard = event.clipboardData;
            if (!clipboard) return false;

            // Inside a code block, always let ProseMirror paste raw plain text natively
            if (editor.isActive('codeBlock')) {
              return false;
            }

            const html = clipboard.getData('text/html');
            const plainText = clipboard.getData('text/plain');
            const hasDocumentText = hasMeaningfulDocumentContent(html, plainText);

            // 1. Intercept IMAGE-ONLY pastes (do NOT hijack Word/Office docs that include both text and a bitmap preview)
            const imageItems = Array.from(clipboard.items).filter(
              (item) => item.kind === 'file' && item.type.startsWith('image/'),
            );
            if (imageItems.length > 0 && !hasDocumentText) {
              event.preventDefault();
              for (const item of imageItems) {
                const file = item.getAsFile();
                if (file) {
                  void handleImageFile(file, file.name || 'pasted-image.png');
                }
              }
              return true;
            }

            // 2. Standalone Excel/Sheets Table Paste + 50-Row Threshold Rule
            //    (Returns null for mixed documents containing text outside a table or multiple tables)
            const parsedTable = parseClipboardTable(html, plainText);
            if (parsedTable) {
              event.preventDefault();
              if (parsedTable.kind === 'data-grid') {
                editor
                  .chain()
                  .focus()
                  .insertContent([
                    {
                      type: 'dataGrid',
                      attrs: {
                        title: `Pasted Table (${parsedTable.rowCount} rows)`,
                        columns: parsedTable.columns,
                        rows: parsedTable.rows,
                      },
                    },
                    { type: 'paragraph' },
                  ])
                  .run();
                options.onToast?.(
                  `Large table (${parsedTable.rowCount} rows > ${TABLE_ROW_THRESHOLD}) converted to 60 FPS Virtualized Data Grid`,
                );
              } else {
                editor.chain().focus().insertContent(parsedTable.sanitizedHtml).run();
                options.onToast?.(
                  `Pasted interactive table (${parsedTable.rowCount} × ${parsedTable.colCount})`,
                );
              }
              return true;
            }

            // 3. Rich HTML document with embedded base64 data:image/... URIs:
            //    Upload images to WebP/R2 AND preserve 100% of the document's text, headings, lists, and tables
            if (html && /src\s*=\s*["']?\s*data:image\//i.test(html)) {
              event.preventDefault();
              void handleRichDocumentWithEmbeddedImages(html);
              return true;
            }

            // 4. Rich HTML document from Word / Google Docs / Web pages:
            //    Clean Office/Google Docs wrappers (e.g. <b style="font-weight:normal">) while preserving ALL content
            if (html && hasDocumentText) {
              const cleanedHtml = sanitizePastedDocumentHtml(html);
              if (cleanedHtml.trim().length > 0) {
                event.preventDefault();
                editor
                  .chain()
                  .focus()
                  .insertContent(cleanedHtml, { parseOptions: { preserveWhitespace: false } })
                  .run();
                return true;
              }
            }

            // 5. Plain text paste: let ProseMirror insert the complete text natively
            return false;
          },

          handleDrop(_view, event) {
            const files = event.dataTransfer?.files;
            if (!files || files.length === 0) return false;

            let handled = false;
            for (const file of Array.from(files)) {
              const lower = file.name.toLowerCase();
              if (file.type.startsWith('image/')) {
                event.preventDefault();
                handled = true;
                void handleImageFile(file, file.name);
              } else if (lower.endsWith('.xlsx') || lower.endsWith('.csv')) {
                event.preventDefault();
                handled = true;
                void handleSpreadsheetFile(file);
              } else if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
                event.preventDefault();
                handled = true;
                options.onMarkdownFileDrop?.(file);
              }
            }
            return handled;
          },
        },
      }),
    ];
  },
});
