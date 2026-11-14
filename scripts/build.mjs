#!/usr/bin/env node
/**
 * Reliable build runner for this repo on Windows.
 *
 * Why this exists: on this machine `pnpm build` and `pnpm exec tsdown` both
 * return 0 (or 126) with NO output and produce no `lib/` — the pnpm script
 * shim does not actually execute the binary. Invoking tsdown's real entry
 * directly works and reports errors properly.
 *
 * Usage: node scripts/build.mjs
 * Exits non-zero when the build fails, and verifies that `lib/` exists.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const entry = resolve(root, 'node_modules/tsdown/dist/run.mjs')

if (!existsSync(entry)) {
  console.error(`build: tsdown entry not found at ${entry} — run pnpm install first`)
  process.exit(1)
}

const result = spawnSync(process.execPath, [entry], { cwd: root, stdio: 'inherit' })

if (result.error) {
  console.error(`build: failed to spawn tsdown: ${result.error.message}`)
  process.exit(1)
}
if (result.status !== 0) {
  console.error(`build: tsdown exited with ${result.status}`)
  process.exit(result.status ?? 1)
}

if (!existsSync(resolve(root, 'lib'))) {
  console.error('build: tsdown reported success but produced no lib/ directory')
  process.exit(1)
}

console.log('build: ok — lib/ produced')
