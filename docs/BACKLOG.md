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

## Still open

### `panel-route.ts`: write actions over POST

**Where**: `src/host/panel-route.ts`.

**Today**: every action — including `stopTask`, `deleteTask`, `answerApproval`,
`pruneUnopenable` — is dispatched from query parameters on a GET.

**Why it was not done**: the route is registered `auth: 'required'` and the GUI
presents owner credentials on same-origin fetches, so a cross-site GET is refused
before the action runs. The remaining risk is a same-origin `GET` accidentally
triggering a write (a link prefetch, a browser extension), not CSRF.

**Done means** writes require `POST` with a JSON body, and the client's
`callRemote` sends the method accordingly. Defence in depth, not a fix.

### SSE, if the latency is ever felt

**Where**: `src/client/task-feed.ts`.

**Today**: a 2 s poll. Correct, and cheap at one timer.

**Done means** the host route emits a snapshot on change instead of the client
asking, with a reconnect path. Worth it only after someone says the 2 s delay is
noticeable in use.