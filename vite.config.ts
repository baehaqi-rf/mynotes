import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { cloudflare } from '@cloudflare/vite-plugin';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    cloudflare({
      configPath: './wrangler.jsonc',
      persistState: true,
    }),
  ],
  resolve: {
    alias: {
      '@': '/src',
      '@shared': '/shared',
    },
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/shiki') || id.includes('node_modules/@shikijs')) {
            if (id.includes('/langs/')) {
              return undefined;
            }
            return 'shiki-core';
          }
          if (id.includes('node_modules/@tiptap') || id.includes('node_modules/prosemirror')) {
            return 'editor';
          }
          if (id.includes('node_modules/@tanstack')) {
            return 'table';
          }
          if (id.includes('node_modules/dexie')) {
            return 'dexie';
          }
          if (id.includes('node_modules/marked') || id.includes('node_modules/dompurify')) {
            return 'markdown-vendor';
          }
          if (id.includes('node_modules/fflate')) {
            return 'archive';
          }
        },
      },
    },
  },
});
