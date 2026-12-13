import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => ({
  // Private builds have fixed feature sets. Do not inherit .env files or
  // expose VITE_* variables from a previous integration build.
  ...(['owner', 'text'].includes(mode) ? { envDir: false as const, envPrefix: [] } : {}),
  plugins: [react(), mode === 'owner' && {
    name: 'classroom-owner',
    configResolved(config) {
      if (!config.isProduction) throw new Error('Private access requires a production build')
    },
    transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'classroom-access', content: 'owner-only' } }],
  }, mode === 'text' && {
    name: 'classroom-text',
    configResolved(config) {
      if (!config.isProduction) throw new Error('Text access requires a production build')
    },
    // A separate entry prevents capture, provider, offline and mock routes
    // from reaching this deployment, even when integration flags are set.
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!html.includes('src="/src/main.tsx"')) throw new Error('Missing app entry')
        return {
          html: html.replace('src="/src/main.tsx"', 'src="/src/text/main.tsx"'),
          tags: [{ tag: 'meta', attrs: { name: 'classroom-access', content: 'text-only' } }],
        }
      },
    },
  }],
  publicDir: mode === 'mock' ? 'public' : false,
  build: { outDir: '../../work/pr09a/dist', emptyOutDir: true },
  // The audio worklet is shared with the desktop application and lies outside this package.
  server: { host: '127.0.0.1', strictPort: true, fs: { allow: ['.', '../../static'] } },
  preview: { host: '127.0.0.1', strictPort: true },
  define: { __BUILD_ID__: JSON.stringify('web-alpha-0.1.0-pr09a') },
}))
