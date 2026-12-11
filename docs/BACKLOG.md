# Backlog

Work that was deliberately deferred. Each entry says where it is, why it was not
done at the time, and what "done" means — so a later iteration does not have to
rediscover the context.

Committed work lives in git history; this file exists for the things that were
**decided against** rather than forgotten.

---

## 1. Per-Task workspace root (multi-workspace)

**Where**: `src/host/worker-manager.ts` → `resolveWorkspaceRoot()`.

**Today**: it reads the single compatibility id (`deps.routerSessionId?.()`) and
falls back to `workingDirectory.defaultDirectory`. With two workspaces open, every
Worker's per-task directory is created under whichever Router was registered most
recently — so a Task accepted in workspace A gets its `tasks/<taskId>` under
workspace B.

The Task already carries the answer: `task.routerSessionId` records the Router
that accepted it, and `TaskCoordinator.accept` writes it.

**Why it was not done with the multi-Router work**: the Router's cwd is not on the
Task; it has to be read from the session store
(`sessionPersistence.stat(routerSessionId).header.cwd`), which is **async**. The
launch path is async already, but `resolveWorkspaceRoot` is called from inside
`ensureTaskDirectory` on a path whose signature and callers were part of a large
refactor. Doing both at once would have buried the review fixes in a diff nobody
could review. It is also only observable with two workspaces open.

**Done means**:

- `resolveWorkspaceRoot(task?: Task)` prefers the cwd of `task.routerSessionId`,
  falls back to the compatibility id, then to `workingDirectory.defaultDirectory`;
- a test with two Routers whose `sessionPersistence.stat` reports different cwds
  asserts each Task's directory lands under its own workspace;
- the fallback order is documented in place, because "which workspace" is the
  kind of question that later reads wrong without it.

---

## 2. Split `src/index.ts`

**Where**: `src/index.ts`, roughly 1200 lines.

**Today**: `apply()` holds the runtime assembly, the approval waterfall takeover,
agent classification and tool scoping, the Fast Path interception, restart
recovery, and the panel/route registration. It is the file every change touches
and the one that is hardest to review.

**Why it was not done**: the coordinator/multi-Router work already rewrote most of
its call sites; splitting inside the same change would have made both diffs
unreadable. Reviewability was the reason, not effort.

**Done means** the pieces move out with **no behaviour change** and the suite stays
green throughout, one extraction per commit:

| Extract | Contents |
|---|---|
| `host/approval-bridge.ts` | the `approval/request` waterfall listener, the pending ledger, `answerApproval`, and the 10-minute timeout cancellation |
| `host/agent-classifier.ts` | `classifyAgent`, preset resolution, tool restriction, the Router warning |
| `host/recovery.ts` | `relinkWorkerSessions`, the restart reconciliation, `restoreStore` |
| `host/dsh-adapter.ts` | one place for the `ctx as unknown as { … }` casts, so an unstable host surface is isolated instead of scattered |

The adapter is the point of the exercise: with the host casts in one file, a DSH
API change is one edit rather than a search.

---

## 3. Panel transport: one feed, and possibly SSE

**Where**: `src/client/task-feed.ts` (5s) and `src/client/host.tsx` (2s).

**Today**: the sidebar badges and the panel container each run their own
`setInterval` against the same `action=snapshot` endpoint. Two timers, two
requests, two latency profiles for the same data — and the container does not use
the feed that already exists.

**Why it was not done**: it is a client-side optimisation with no correctness
impact, and the panel was in the middle of being changed for other reasons
(`selectedTargets`, the highlight sync).

**Done means**, in this order:

1. `PanelContainer` subscribes to `task-feed` instead of polling — one timer, and
   the panel updates on the badge's cadence. This alone removes the duplication
   and is a small change;
2. *then* consider SSE: the host route emits a snapshot on change instead of the
   client asking. Worth it only if the 2s delay is actually felt; it adds a
   long-lived connection and a reconnect story to a plugin that currently needs
   neither.

Do 1 regardless. 2 needs an argument that the latency matters.

---

## 4. `panel-route.ts`: write actions over POST

**Where**: `src/host/panel-route.ts`.

**Today**: every action — including `stopTask`, `deleteTask`, `answerApproval`,
`pruneUnopenable` — is dispatched from query parameters on a GET.

**Why it was not done**: the route is registered `auth: 'required'` and the GUI
presents owner credentials on same-origin fetches, so a cross-site GET is refused
before the action runs. The remaining risk is a same-origin `GET` accidentally
triggering a write (a link prefetch, a browser extension), not CSRF.

**Done means** writes require `POST` with a JSON body, and the client's
`callRemote` sends the method accordingly. Defence in depth, not a fix.
