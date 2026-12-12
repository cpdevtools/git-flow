import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Test against the workspace's core source, as typecheck does, so the
    // tests need no build of @cpdevtools/git-flow-deploy first.
    alias: {
      '@cpdevtools/git-flow-deploy': fileURLToPath(
        new URL('../git-flow-deploy/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    globals: true,
    environment: 'node',
  },
});
