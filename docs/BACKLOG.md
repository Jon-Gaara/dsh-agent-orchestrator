# Backlog

Work that was deliberately deferred. Each entry says where it is, why it was not
done at the time, and what "done" means — so a later iteration does not have to
rediscover the context.

Committed work lives in git history; this file exists for the things that were
**decided against** rather than forgotten.

---

## Done in 1.2.0

Three items lived here and are now shipped. Kept as a record of what "done" meant,
because each one had a defined acceptance criterion and it is worth knowing whether
it was met.

### 1. Per-Task workspace root ✅

`resolveWorkspaceRoot(task)` prefers the cwd of `task.routerSessionId`, falls back
to the compatibility id, then to `workingDirectory.defaultDirectory`. Acceptance was
"a test with two Routers reporting different cwds asserts each Task's directory
lands under its own workspace" — `tests/workspace-root.spec.ts` does exactly that,
with two real temporary directories.

The estimate was pessimistic: `sessionCwd` was already async, so this did not change
the launch path's signature at all.

### 2. Split `src/index.ts` ✅

1219 → 857 lines, four extractions, each verified green:

| File | Lines | What moved |
|---|---|---|
| `host/agent-classifier.ts` | 292 | preset resolution, tool scoping, the retried allow list and path guard, prompt registration |
| `host/approval-bridge.ts` | 121 | the approval ledger, the answer channel, the race against the native answerer, the timeout |
| `host/recovery.ts` | 124 | session relinking and the startup reconcile |
| `host/dsh-adapter.ts` | 63 | the only place the plugin touches host APIs it cannot `inject` |

The adapter is the point of the exercise: a DSH API change is now one edit instead
of a search for casts.

### 3. One feed for the panel ✅

`PanelContainer` is a `task-feed` subscriber; the client has exactly one
`setInterval`. The feed polls at the panel's 2 s rather than the badge's 5 s — one
timer at the faster cadence is fewer requests (0.5/s vs 0.7/s) and the panel no
longer feels two seconds behind.

SSE is still not implemented, and that is deliberate: it needs an argument that the
latency is actually felt, plus a reconnect story this plugin does not otherwise
need.

---

## Done in 1.2.2

### `panel-route.ts`: write actions over POST ✅

The auth:required route still refused cross-site GETs, but a same-origin GET (link
prefetch, browser extension) could accidentally mutate. In 1.2.2 write actions
(`selectTarget`, `stopTask`, `openWorker`, `deleteTask`, `pruneUnopenable`,
`answerApproval`, `markSessionBroken`) require `POST` with a JSON body; reads
(`snapshot`, `viewSource`, `viewReport`) stay GET. The client's `callRemote` picks
the method accordingly, and there are route transport tests for both directions.

### DSH 0.3.0-rc.3 toolchain alignment ✅

Peer and dev dependencies track the running DSH release (0.3.0-rc.3, cordis 4.2.1,
schemastery 3.20.1). Only rc.2 → rc.3 guide items are Chat and Computer use; they
do not touch our presets or panel surfaces. Also removed the `clientModules`
direct-property probe that threw under Cordis 4.2 (now uses `ctx.get`).

## Still open

### SSE, if the latency is ever felt

**Where**: `src/client/task-feed.ts`.

**Today**: a 2 s poll. Correct, and cheap at one timer.

**Done means** the host route emits a snapshot on change instead of the client
asking, with a reconnect path. Worth it only after someone says the 2 s delay is
noticeable in use.
