import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// The API's address during development. The dashboard calls /v1/... on its own origin and Vite
// forwards it, so the browser sees one site: the refresh cookie works and no CORS is needed.
const API_URL = process.env['BEACON_API_URL'] ?? 'http://127.0.0.1:3000';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: { '/v1': { target: API_URL } },
  },
  test: {
    include: ['src/**/*.test.ts'],
  },
});
