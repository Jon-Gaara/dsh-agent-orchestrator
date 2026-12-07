import { defineConfig } from 'tsdown'

// Host half only. The Client half is built separately by tsdown.client.config.ts
// as a flat `lib/client.js` IIFE script (the DSH web shell loads client bundles
// as classic scripts; a `.mjs` with `export {}` fails to parse there).
export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  clean: false,
  format: 'esm',
  dts: true,
  // Only packages the HOST HALF imports. Listing a peer that src/ never imports
  // hides the real dependency surface (a review found 8 such entries).
  external: [
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-api-session-controller',
    '@deepseek-ai/dsh-session',
    '@deepseek-ai/dsh-tools',
    '@deepseek-ai/dsh-typert-protocol',
    '@deepseek-ai/schemastery',
  ],
})
