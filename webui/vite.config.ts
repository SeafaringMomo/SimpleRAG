import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'node:path'

/**
 * Two targets:
 *  - `npm run dev`: Vite serves the UI and proxies /api to the FastAPI dev
 *    server, so no CORS setup is needed.
 *  - `npm run build`: emits a static bundle into `dist/`, which FastAPI mounts
 *    at `/`. `base: '/'` is required: asset URLs must be absolute because a
 *    deep link such as `/settings/qa` is served the same `index.html`, and a
 *    relative `./assets/...` would resolve against `/settings/` and 404.
 */
export default defineConfig({
  plugins: [react()],
  base: '/',
  resolve: {
    alias: { '@': path.resolve(import.meta.dirname, 'src') },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8000', changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        chunkFileNames: 'assets/[name]-[hash].js',
        entryFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]',
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
  },
})
