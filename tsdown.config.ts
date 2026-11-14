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
  external: [
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-agent',
    '@deepseek-ai/dsh-api-session-controller',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-renderer',
    '@deepseek-ai/dsh-client-ui-settings',
    '@deepseek-ai/dsh-client-ui-layout',
    '@deepseek-ai/dsh-client-ui-sidebar',
    '@deepseek-ai/dsh-client-ui-workspace',
    '@deepseek-ai/dsh-host-webserver',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-permission-presets',
    '@deepseek-ai/dsh-scope',
    '@deepseek-ai/dsh-session',
    '@deepseek-ai/dsh-session-persistence',
    '@deepseek-ai/dsh-system-prompt',
    '@deepseek-ai/dsh-tools',
    '@deepseek-ai/dsh-typert-protocol',
    '@deepseek-ai/dsh-workspace',
    '@deepseek-ai/schemastery',
    '@deepseek-ai/dsh-skill',
    '@deepseek-ai/dsh-attachment',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-subprocess',
    '@deepseek-ai/dsh-settings',
    '@deepseek-ai/dsh-client-ui-plugin-manager',
  ],
})
