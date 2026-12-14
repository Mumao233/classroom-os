import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => ({
  // Private builds have fixed feature sets. Do not inherit .env files or
  // expose VITE_* variables from a previous integration build.
  ...(['owner', 'text', 'alpha'].includes(mode) ? { envDir: false as const, envPrefix: [] } : {}),
  plugins: [react(), mode === 'owner' && {
    name: 'classroom-owner',
    configResolved(config) {
      if (!config.isProduction) throw new Error('Private access requires a production build')
    },
    transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'classroom-access', content: 'owner-only' } }],
  }, (mode === 'text' || mode === 'alpha') && {
    name: 'classroom-invited',
    configResolved(config) {
      if (!config.isProduction) throw new Error('Invited access requires a production build')
    },
    // The text deployment keeps its isolated entry. Alpha mounts the complete
    // application, including the local-only microphone adapter.
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!html.includes('src="/src/main.tsx"')) throw new Error('Missing app entry')
        // Keep the filing links in the document even when the app cannot start.
        const footer = readFileSync(new URL('./src/text/filing.html', import.meta.url), 'utf8')
        return {
          html: (mode === 'text' ? html.replace('src="/src/main.tsx"', 'src="/src/text/main.tsx"') : html)
            .replace('</body>', () => footer + '</body>'),
          tags: [{ tag: 'meta', attrs: { name: 'classroom-access', content: mode === 'text' ? 'text-only' : 'alpha-beta' } }],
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
