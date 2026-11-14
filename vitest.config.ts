import { defineConfig } from 'vitest/config'

// Client tests (added by Task 11) opt into a jsdom environment via a
// per-file `// @vitest-environment jsdom` comment; the default is node.
//
// `oxc.decorator.legacy: true` is NOT what makes this plugin's Remote methods
// work, and it does not "enable the TC39 decorators" anything declares. This
// build's oxc transform only supports TS LEGACY decorators — the
// `(target, propertyKey, descriptor)` form — so the flag simply makes the
// transform accept the decorator SYNTAX that appears in the dependency graph
// without failing the parse. It cannot make a legacy-compiled decorator behave
// like a TC39 one.
//
// That is exactly why `src/host/remote.ts` does NOT use the `@Remote(...)`
// decorator: `dsh-typert-protocol`'s `Remote` reads a TC39 decorator context
// (`context.name`), which never exists under this transform, so applying it
// throws "require a public instance method with a string name". remote.ts
// instead attaches the byte-identical marker record by hand
// (`markRemoteMethod`), which is the artifact `remoteMethods()` and the Typert
// Gateway's SRC discovery read. The production tsdown bundle (TC39 decorators)
// would produce the same marker from the decorator itself. See the header
// comment in src/host/remote.ts — the two files are deliberately consistent,
// and this one must not be read as claiming the decorator is used here.
//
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
