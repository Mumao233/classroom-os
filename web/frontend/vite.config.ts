import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => ({
  // The owner build has one fixed feature set. Do not inherit .env files or
  // expose VITE_* variables from a previous integration build.
  ...(mode === 'owner' ? { envDir: false as const, envPrefix: [] } : {}),
  plugins: [react(), mode === 'owner' && {
    name: 'classroom-owner',
    configResolved(config) {
      if (!config.isProduction) throw new Error('Private access requires a production build')
    },
    transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'classroom-access', content: 'owner-only' } }],
  }],
  publicDir: mode === 'mock' ? 'public' : false,
  build: { outDir: '../../work/pr09a/dist', emptyOutDir: true },
  // The audio worklet is shared with the desktop application and lies outside this package.
  server: { host: '127.0.0.1', strictPort: true, fs: { allow: ['.', '../../static'] } },
  preview: { host: '127.0.0.1', strictPort: true },
  define: { __BUILD_ID__: JSON.stringify('web-alpha-0.1.0-pr09a') },
}))
