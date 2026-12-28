import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { parseClipboardTable } from '@/editor/excelPasteParser';
import { parseCsvText, parseXlsxArrayBuffer } from '@/editor/xlsxParser';
import { dataUriToBlob, uploadOrQueueImage } from '@/sync/imageUpload';

export interface ExcelAndMediaOptions {
  getNoteId: () => string | null;
  onToast?: (msg: string) => void;
  onMarkdownFileDrop?: (file: File) => void;
}

const excelAndMediaPluginKey = new PluginKey('excel-and-media-paste');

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
      const noteId = options.getNoteId();
      if (!noteId) return;
      options.onToast?.('Compressing image to WebP…');
      try {
        const result = await uploadOrQueueImage(noteId, file, fileName);
        editor
          .chain()
          .focus()
          .setImage({
            src: result.isPending ? result.src : result.src,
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

    const handleSpreadsheetFile = async (file: File) => {
      try {
        const lower = file.name.toLowerCase();
        const payload = lower.endsWith('.csv')
          ? parseCsvText(await file.text(), file.name)
          : parseXlsxArrayBuffer(await file.arrayBuffer(), file.name);

        editor
          .chain()
          .focus()
          .insertContent({
            type: 'dataGrid',
            attrs: {
              title: payload.title || file.name,
              columns: payload.columns,
              rows: payload.rows,
            },
          })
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

            // 1. Intercept pasted image files (Strict Ban on Base64 -> WebP -> R2)
            const imageItems = Array.from(clipboard.items).filter(
              (item) => item.kind === 'file' && item.type.startsWith('image/'),
            );
            if (imageItems.length > 0) {
              event.preventDefault();
              for (const item of imageItems) {
                const file = item.getAsFile();
                if (file) {
                  void handleImageFile(file, file.name || 'pasted-image.png');
                }
              }
              return true;
            }

            const html = clipboard.getData('text/html');
            const plainText = clipboard.getData('text/plain');

            // 2. Intercept pasted HTML containing base64 data:image/... URIs
            if (html && /src=["']data:image\//i.test(html)) {
              const match = html.match(/src=["'](data:image\/[^"']+)["']/i);
              if (match?.[1]) {
                const blob = dataUriToBlob(match[1]);
                if (blob) {
                  event.preventDefault();
                  void handleImageFile(blob, 'pasted-image.png');
                  return true;
                }
              }
            }

            // 3. Custom Open-Source Excel/Sheets Paste Parser + 50-Row Threshold Rule
            const parsedTable = parseClipboardTable(html, plainText);
            if (parsedTable) {
              event.preventDefault();
              if (parsedTable.kind === 'data-grid') {
                editor
                  .chain()
                  .focus()
                  .insertContent({
                    type: 'dataGrid',
                    attrs: {
                      title: `Pasted Table (${parsedTable.rowCount} rows)`,
                      columns: parsedTable.columns,
                      rows: parsedTable.rows,
                    },
                  })
                  .run();
                options.onToast?.(
                  `Large table (${parsedTable.rowCount} rows > 50) converted to 60 FPS Virtualized Data Grid`,
                );
              } else {
                editor.chain().focus().insertContent(parsedTable.sanitizedHtml).run();
                options.onToast?.(
                  `Pasted interactive table (${parsedTable.rowCount} × ${parsedTable.colCount})`,
                );
              }
              return true;
            }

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
