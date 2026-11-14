import { defineConfig } from 'tsdown'

// Entry files (src/index.ts, src/client/index.tsx) are wired by later tasks.
// Every @deepseek-ai/dsh-* package is a peer and must stay external.
export default defineConfig({
  entry: ['src/index.ts', 'src/client/index.tsx'],
  outDir: 'lib',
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
