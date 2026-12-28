import path from 'path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Fase 0 (blindagem): nenhum segredo é embutido no build.
// A antiga injeção de GEMINI_API_KEY/API_KEY via `define` foi removida:
// chave de API no JavaScript entregue ao navegador é chave vazada.
// Se um dia o app precisar de IA, a chamada passa por um servidor próprio.
export default defineConfig({
  server: {
    port: 3000,
    host: '0.0.0.0',
  },
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
});
