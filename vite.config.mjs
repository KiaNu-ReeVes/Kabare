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
    proxy: {
      '/api': 'https://kavare.ir',
      '/socket.io': { target: 'https://kavare.ir', ws: true },
      '/app-shell.html': 'https://kavare.ir',
      '/room-template.html': 'https://kavare.ir',
      '/app.js': 'https://kavare.ir',
      '/room.js': 'https://kavare.ir'
    }
  }
}));
