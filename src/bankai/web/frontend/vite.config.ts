import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Build the SPA directly into the package's static dir so FastAPI can
// serve it. The output is committed to the repo so the server never
// needs Node.js.
const api = process.env.BANKAI_API ?? 'http://localhost:9988';

export default defineConfig({
  plugins: [react()],
  base: '/',
  resolve: {
    // zon/ui draws its icons from lucide-react; ours are Licht's everywhere (src/icons).
    alias: { '@': path.resolve(__dirname, 'src'), 'lucide-react': path.resolve(__dirname, 'src/icons/zon.ts') },
  },
  build: {
    outDir: path.resolve(__dirname, '../static'),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // Icons and the component library in one file each: split per page, a page pulled in some thirty
        // files of a kilobyte (one per icon), six at a time over HTTP/1.1 (Dec 2026).
        manualChunks(id) {
          if (id.includes('node_modules/licht-icons') || id.includes('src/icons')) return 'icons';
          if (id.includes('node_modules/@zonsh/ui') || id.includes('node_modules/@base-ui')) return 'ui';
          return undefined;
        },
      },
    },
  },
  // BANKAI_API points the dev server at a running bankai, e.g.
  // http://seireitei:7003, to work on the UI against real data.
  server: {
    proxy: {
      '/api': { target: api, changeOrigin: true },
      '/ws': { target: api.replace(/^http/, 'ws'), ws: true, changeOrigin: true },
    },
  },
});
