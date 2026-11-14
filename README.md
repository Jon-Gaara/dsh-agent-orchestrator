# dsh-router-worker

**Super Agent** — a DSH bundle that splits one conversation into a **Router**
session and dynamically created **Worker** sessions, so a long task runs in its
own context and its result comes back as a report instead of a wall of text.

The split is *structural*, not a prompt instruction. The Router session holds
no file-writing tool and never investigates the code itself; the Worker session
holds no way to talk to you. Each request that the Router accepts becomes a
Task, and each Task gets exactly one Worker session with its own directory.

---

## What it does

| | Router (主 Session) | Worker (执行器) |
|---|---|---|
| Purpose | evaluate the request, route it, report back | do the actual work |
| Tools | `router_route`, `router_read`, `router_reply` | `worker_ack`, `worker_report`, `worker_handback` |
| File writes | none (the preset's file tool has `write: false`, `edit: false`) | yes |
| Sessions | one, the one you type in | one per Task, created on demand |

- **Slow Path** — the Router model reads your message and calls `router_route`
  with `accept` / `attach` / `stop` / `ignore`. An `accept` creates the Task and
  starts a Worker.
- **Fast Path** — a message that carries an explicit `@<taskId>` reference (or
  targets the task selected in the panel) goes **straight to that Worker's
  inbox**. The Router model is not invoked at all.
- **Reports** — a Worker calls `worker_report`; the report is written to the
  Task and a single structured message is injected into the Router session, so
  the Router "finds out by itself" instead of polling.
- **The panel** — the sidebar gains a **Super Agent** entry listing every Task
  with its state, elapsed time, latest summary and the Worker session id, plus
  the actions *open Worker session*, *set as follow-up target*, *stop* and
  *view original request*.

---

## Install

The bundle is a normal DSH bundle (`dsh.bundle.patch` → `cordis.patch.yml`).
It must be installed into the profile that runs your sessions, because it
registers the two agent presets as well as the plugin.

```bash
# from the profile's plugin manager (the Harness UI), or:
plugin_manager install_bundle target=<this directory>
plugin_manager set_bundle target=dsh-router-worker enabled=true
```

Requirements:

- DSH `^0.2.1-alpha.2` (see `engines.dsh`). The bundle deliberately does not
  request a version exemption.
- The client half is a web-platform module (`dsh.client.platform: "web"`); it
  needs a browser build of the Harness, not a terminal-only one.

Nothing else is needed: no GitHub/IM account, no second profile, no database.

---

## Use

1. Start (or select) a session that runs the **Router preset**
   (`dsh-router-worker-router`). The preset is marked as internal, so it is
   usually selected by the bundle rather than by hand.
2. Type a request, e.g. `帮我给这个仓库加一个 README`.
3. The Router accepts it; a Worker session starts and works in
   `<workspace>/tasks/<taskId>`.
4. Open the **Super Agent** panel in the sidebar to watch the Task list. Click
   *open Worker session* to watch the Worker live.
5. When the Worker reports, the Router replies in the session.
6. To add a follow-up to that Worker without re-inferring anything, type
   `@<taskId> 再把按钮也改一下` (the task id is shown in the panel). It is
   delivered straight to the Worker's inbox.

---

## Configuration

All keys live under the plugin's own config row; the defaults below are the
ones shipped in `src/config.ts`.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `maxWorkers` | number (1–16) | `3` | How many Worker sessions may run at once. A Task accepted while all slots are busy stays `pending` and starts when a slot frees. |
| `routerPreset` | string | `dsh-router-worker-router` | The preset the Router session runs. |
| `workerPreset` | string | `dsh-router-worker-worker` | The preset every Worker session runs. |
| `roleMap` | record | `{ general: { promptFragment: '', toolAllowList: [], modelTier: 'strong' } }` | Per task-type role settings. `promptFragment` is appended to the Worker's system prompt; `toolAllowList` and `modelTier` are recorded only (see limitations). |
| `assessmentTimeoutMs` | number | `120000` | How long the Router may spend evaluating a batch of messages. |
| `retry` | object | `{ baseMs: 5000, maxMs: 300000, attempts: 3 }` | Backoff for transient (model/network) failures when creating a Worker session: 5 s, doubling, capped at 300 s, at most 3 retries. |

Example:

```json
{
  "maxWorkers": 5,
  "roleMap": {
    "general": { "promptFragment": "你是通用执行者，只做被要求的改动。", "toolAllowList": [], "modelTier": "strong" },
    "research": { "promptFragment": "先读后写，给出可核查的来源。", "toolAllowList": [], "modelTier": "strong" }
  }
}
```

---

## Known limitations (v1)

- **`roleMap[*].toolAllowList` and `modelTier` are configuration-only.** They
  are parsed and stored, but nothing enforces the tool allow-list and no model
  tiering is applied per task type. Do not rely on them for isolation.
- **`roleMap` per-type model tiering is not applied** — every Worker runs with
  the model the Worker preset chooses.
- **The panel's `running` / `queued` counters are not live yet.** They are
  placeholders in the snapshot; the task rows themselves are real.
- **The `Watchdog` is not implemented.** Nothing monitors a silent Worker; a
  Worker that never reports leaves its Task `running` until you stop it.
- **The panel snapshot re-ships each task's full `source.text` on every 2 s
  poll** — the wire payload grows with the size of the original requests. It is
  reported, not redesigned, in this version.
- **The Client's Remote call channel (`/api` Connection RPC wire format) has
  never been verified against a running Host.** This is the single highest
  risk of the bundle and the first thing to check in a real GUI.

---

## Verification record

The in-memory end-to-end flow is covered by `tests/e2e.spec.ts`: accept →
launch → Fast Path follow-up → worker report → report reaches the Router →
Router replies, over the real `TaskStore`, `WorkerSlots`, `SessionBridge`,
`WorkerManager`, `ReportRelay` and routing helpers, with only the DSH
`sessionController` faked.

The real-GUI run (a live Harness session with the bundle installed) is
performed by the maintainer after installation; its observations are recorded
in the task report, not here.
