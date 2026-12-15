import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

// Normalise line endings: git checks this file out as CRLF on Windows, and a
// plain split on "id: ...\n" then finds nothing. The suite reported ZERO
// tests instead of failing, so the preset went unguarded for a while.
const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n')

// Split the patch text at the two preset blocks so absence-assertions are
// scoped to the right preset and not polluted by the other one's rows.
// Split on the preset's *config* id lines (ending with a newline) so we do not match the
// `-preset` insert-row ids (`dsh-agent-orchestrator-router-preset`) that precede each block.
const routerBlock = patch.split('id: dsh-agent-orchestrator-router\n')[1].split('id: dsh-agent-orchestrator-worker\n')[0]
const workerBlock = patch.split('id: dsh-agent-orchestrator-worker\n')[1]

describe('cordis.patch.yml', () => {
  it('defines both presets with the fixed ids', () => {
    expect(patch).toContain('id: dsh-agent-orchestrator-router')
    expect(patch).toContain('id: dsh-agent-orchestrator-worker')
    expect(patch).toContain("name: '@deepseek-ai/dsh-agent-preset'")
  })

  it('declares the host plugin row and relies on dsh.client for the browser half', () => {
    expect(patch).toContain('- id: dsh-agent-orchestrator')
    expect(patch).toContain('name: dsh-agent-orchestrator')
    // The browser half is loaded via the package.json `dsh.client` declaration,
    // NOT via a cordis.patch.yml insert row: a `name: <pkg>/client` row would
    // make Cordis try to import the browser module as a host plugin, which
    // fails ("failed to import"). Mirrors the official prototype's patch and
    // the installed dsh-context / dsh-preview-media bundles.
    expect(patch).not.toContain('name: dsh-agent-orchestrator/client')
  })

  // The Router used to ship `tool-fs` (read-only) and `shell`, which is enough
  // for a model to do the work ITSELF: a real session with this preset ran 37
  // tool calls (read / pwsh / skill) and never called router_route. The split
  // has to be structural, so the preset carries no execution tool at all.
  it('gives the router no execution tools whatsoever', () => {
    for (const forbidden of ['id: shell', 'id: tool-fs', 'id: tool-jobs', 'id: tool-skill', 'id: skill-filesystem']) {
      expect(routerBlock, `router preset must not contain "${forbidden}"`).not.toContain(forbidden)
    }
    // What it keeps: instructions, time, context management.
    expect(routerBlock).toContain('maxBytes: 65536')
    expect(routerBlock).toContain('thresholdChars: 8192')
    expect(routerBlock).toContain('headChars: 4096')
    expect(routerBlock).toContain('tailChars: 1024')
  })

  it('keeps forbidden tools out of the router preset block', () => {
    for (const forbidden of [
      'tool-subagent',
      'tool-web',
      'tool-fs-search',
      'tool-todo',
      'tool-ask-user',
      'tool-present',
      'plan-mode',
      'tool-plugin-manager',
      'tool-schedule',
      'tool-goal',
      'tool-workflow',
      'persona',
    ]) {
      expect(routerBlock, `router must not contain ${forbidden}`).not.toContain(forbidden)
    }
  })

  it('gives the worker execution tools but no cross-session messaging', () => {
    // Full-name assertions with the trailing quote: `tool-fs` is a substring of
    // `tool-fs-search`, and `tool-subagent` of `tool-subagent-control`, so a bare
    // substring check could pass with the shorter row deleted.
    expect(workerBlock).toContain("name: '@deepseek-ai/dsh-tool-fs'")
    expect(workerBlock).toContain("name: '@deepseek-ai/dsh-tool-fs-search'")
    expect(workerBlock).toContain("name: '@deepseek-ai/dsh-tool-subagent'")
    expect(workerBlock).toContain("name: '@deepseek-ai/dsh-tool-subagent-control'")
    expect(workerBlock).toContain("name: '@deepseek-ai/dsh-tool-todo'")
    expect(workerBlock).toContain('agentPreset: standard')
  })

  it('gives the worker the exact configured values', () => {
    expect(workerBlock).toContain('fetch: false')
    expect(workerBlock).toContain('allowParallelInProgress: true')
    expect(workerBlock).toContain('thresholdChars: 8192')
    expect(workerBlock).toContain('headChars: 4096')
    expect(workerBlock).toContain('tailChars: 1024')
    expect(workerBlock).toContain('maxBytes: 65536')
    expect(workerBlock).toContain('waitTimeoutMs: 5000')
    // DSH 0.3's tool-fs registers apply_patch by default. Its relative paths
    // live inside the patch text, which the Worker path guard cannot rewrite,
    // so the preset keeps it off explicitly.
    expect(workerBlock).toContain('applyPatch: false')
  })

  it('keeps forbidden tools out of the worker preset block', () => {
    for (const forbidden of ['tool-ask-user', 'tool-present', 'tool-plugin-manager', 'tool-schedule', 'tool-goal']) {
      expect(workerBlock, `worker must not contain ${forbidden}`).not.toContain(forbidden)
    }
  })
})
