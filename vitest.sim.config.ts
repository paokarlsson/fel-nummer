import { defineConfig } from 'vitest/config';
export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify('sim') },
  test: { environment: 'node', include: ['tests/sim/**/*.sim.ts'] },
});
