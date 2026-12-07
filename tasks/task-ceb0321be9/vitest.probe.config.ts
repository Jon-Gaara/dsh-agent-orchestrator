import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')

export default defineConfig({
  root: repoRoot,
  test: {
    include: ['tasks/task-ceb0321be9/**/*.spec.ts'],
    environment: 'node',
    pool: 'threads',
  },
  oxc: {
    decorator: { legacy: true },
  },
})
