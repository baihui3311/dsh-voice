import { defineConfig } from 'tsdown'

// Self-contained replacement for the upstream shared packages/client/tsdown.client.ts
// (not included in this extracted repo). Externals mirror the `dsh.client` declaration
// in package.json: injected slots/layout/locale and the gateway client are provided
// by the host at runtime, so they stay external in the client bundle.
const externals = [
  'react',
  'react-dom',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-api-gateway/client',
  'dsh-voice-notes/remote',
]

export default defineConfig({
  entry: ['lib/types/index.js', 'lib/types/client/index.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'browser',
  target: 'es2024',
  external: externals,
  css: { fileName: 'assets/style.css' },
  dts: false,
  clean: false,
})
