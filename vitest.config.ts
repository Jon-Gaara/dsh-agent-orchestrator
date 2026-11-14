import { defineConfig } from 'vitest/config'

// Client tests (added by Task 11) opt into a jsdom environment via a
// per-file `// @vitest-environment jsdom` comment; the default is node.
//
// `oxc.decorator.legacy: true` enables the TC39 decorators the DSH
// `@Remote(...)` method decorator declares (dsh-typert-protocol), which the
// stock vite transform rejects as "Invalid or unexpected token" in a .ts file.
// The same file also carries `oxc.tsconfig` implicitly from tsconfig.json
// (strict, ES2022), so type-aware behaviour matches `tsc --noEmit`.
export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    environment: 'node',
  },
  oxc: {
    decorator: { legacy: true },
  },
})
