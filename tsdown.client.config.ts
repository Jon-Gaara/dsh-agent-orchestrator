import { defineConfig } from 'tsdown'

// Build ONLY the Client half, as a flat `lib/client.js` classic script
// (window.__ModuleLoader__.load(...) IIFE with NO top-level ESM statements).
// The DSH web shell loads client bundles as classic scripts — a `.mjs` file
// with a trailing `export {}` fails to parse there and the registration never
// runs (observed: the sidebar never gained our entry). Working bundles such as
// dsh-context / dsh-guizang-design all ship a flat lib/client.js.
export default defineConfig({
  entry: ['src/client.ts'],
  outDir: 'lib',
  clean: false,
  format: 'iife',
  dts: false,
  external: [
    'react',
    'react/jsx-runtime',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-renderer',
    '@deepseek-ai/dsh-client-ui-settings',
    '@deepseek-ai/dsh-client-ui-layout',
    '@deepseek-ai/dsh-client-ui-sidebar',
    '@deepseek-ai/dsh-client-ui-workspace',
    '@deepseek-ai/dsh-client-ui-slots',
  ],
})
