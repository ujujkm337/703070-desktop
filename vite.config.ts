import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Renderer is loaded by Electron from a local file (packaged) or from the
// dev server on 127.0.0.1. Everything is bundled locally: no CDN assets.
export default defineConfig({
  base: './',
  root: '.',
  publicDir: false,
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    assetsInlineLimit: 4096,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
});
