import { defineConfig } from 'vitest/config'

// Client tests (added by Task 11) opt into a jsdom environment via a
// per-file `// @vitest-environment jsdom` comment; the default is node.
export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    environment: 'node',
  },
})
