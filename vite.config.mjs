import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ command }) => ({
  root: path.resolve(root, 'client'),
  publicDir: path.resolve(root, 'public'),
  base: command === 'serve' ? '/' : '/dist/',
  plugins: [react()],
  build: {
    outDir: path.resolve(root, 'public/dist'),
    emptyOutDir: true,
    copyPublicDir: false,
    sourcemap: false
  },
  server: {
    port: 5173,
    strictPort: true,
    allowedHosts: ['.kavare.ir'],
    headers: { 'Cache-Control': 'no-store' },
    proxy: {
      '/api': 'http://localhost:3002',
      '/socket.io': { target: 'http://localhost:3002', ws: true },
      '/app-shell.html': 'http://localhost:3002',
      '/room-template.html': 'http://localhost:3002',
      '/app.js': 'http://localhost:3002',
      '/room.js': 'http://localhost:3002'
    }
  }
}));
