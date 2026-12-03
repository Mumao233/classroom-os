import { defineConfig } from 'vitest/config';

// The audio worklet is shared with the desktop application and lies outside this package.
export default defineConfig({ server: { fs: { allow: ['.', '../../static'] } }, test: { environment: 'node', include: ['tests/*.test.ts'] } });
