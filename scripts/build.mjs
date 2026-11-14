#!/usr/bin/env node
/**
 * Reliable build runner for this repo on Windows.
 *
 * Why this exists: on this machine `pnpm build` and `pnpm exec tsdown` both
 * return 0 (or 126) with NO output and produce no `lib/` — the pnpm script
 * shim does not actually execute the binary. Invoking tsdown's real entry
 * directly works and reports errors properly.
 *
 * Two stages:
 *   1. the HOST half — `tsdown.config.ts` → lib/index.mjs + lib/index.d.mts;
 *   2. the CLIENT half — `tsdown.client.config.ts` → lib/client.iife.js,
 *      renamed to the flat `lib/client.js` classic script the DSH web shell
 *      loads (NO top-level ESM statements; a `.mjs` with `export {}` fails to
 *      parse there and the `window.__ModuleLoader__.load(...)` registration
 *      never runs — observed in the sidebar never gaining our entry).
 *
 * Usage: node scripts/build.mjs
 * Exits non-zero when either stage fails, and verifies the expected outputs.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, renameSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const entry = resolve(root, 'node_modules/tsdown/dist/run.mjs')

if (!existsSync(entry)) {
  console.error(`build: tsdown entry not found at ${entry} — run pnpm install first`)
  process.exit(1)
}

// Start from a clean lib/ so stale artifacts never survive a build.
rmSync(resolve(root, 'lib'), { recursive: true, force: true })

const run = (args, label) => {
  const result = spawnSync(process.execPath, [entry, ...args], { cwd: root, stdio: 'inherit' })
  if (result.error) {
    console.error(`build: failed to spawn tsdown (${label}): ${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error(`build: tsdown exited with ${result.status} (${label})`)
    process.exit(result.status ?? 1)
  }
}

console.log('build: stage 1 — host half')
run([], 'host')
if (!existsSync(resolve(root, 'lib/index.mjs'))) {
  console.error('build: host stage produced no lib/index.mjs')
  process.exit(1)
}

console.log('build: stage 2 — client half (flat classic script)')
run(['-c', 'tsdown.client.config.ts'], 'client')
const iifeOut = resolve(root, 'lib/client.iife.js')
const clientOut = resolve(root, 'lib/client.js')
if (!existsSync(iifeOut)) {
  console.error('build: client stage produced no lib/client.iife.js')
  process.exit(1)
}
// Remove any stale flat output before renaming (rewrite, not accumulate).
rmSync(clientOut, { force: true })
renameSync(iifeOut, clientOut)
if (!existsSync(clientOut)) {
  console.error('build: failed to install lib/client.js')
  process.exit(1)
}
// Remove the now-orphaned ESM client output from the old layout if present.
rmSync(resolve(root, 'lib/client/index.mjs'), { force: true })
rmSync(resolve(root, 'lib/client/index.d.mts'), { force: true })
rmSync(resolve(root, 'lib/client'), { recursive: true, force: true })

console.log('build: ok — lib/index.mjs + lib/client.js produced')