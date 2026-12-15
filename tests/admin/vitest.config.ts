import { defineConfig } from 'vitest/config';
import path from 'node:path';

const app = path.resolve(__dirname, '../../bundles/admin/app');

export default defineConfig({
  root: __dirname,
  test: {
    globals: true,
    environment: 'node',
    include: ['{client,server,shared}/**/*.test.{ts,tsx}'],
  },
  resolve: {
    alias: {
      '@': path.join(app, 'client/src'),
      '@app': app,
    },
    dedupe: ['react', 'react-dom'],
  },
});
