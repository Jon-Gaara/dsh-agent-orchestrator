# Glossary

The plugin's vocabulary. Terms only — no implementation, no decisions.

The panel introduces words that sound interchangeable and are not. The entries
below are the ones that have already caused confusion.

---

## Task

One unit of work the Router dispatched to a Worker. Identified by a stable
`task-…` id. Survives restarts.

## Target (追问目标)

The Task a Router's **next message** will be delivered to, instead of being routed.

- It is **Host state**, per Router. Two Routers can have different targets.
- It is **consumed** by the next delivery, successful or not.
- It can be **cleared**, and clearing is a real operation: a target armed by
  mistake must be removable without sending a message. Clearing is not the same
  as "no target yet" — one is an act, the other is a state.
- It says nothing about what the panel is displaying.

## Highlight (高亮)

A row drawn more strongly because it **currently is** some Router's Target.

Derived: it never exists on its own, and it cannot disagree with the Target
without being wrong. Distinct from both "Target" and "Filter".

## Selection (选中)

Ambiguous, and therefore avoided. Say **Target** when the delivery destination is
meant; say **Highlight** when the painting is meant.

## Filter (筛选)

The subset of Tasks a person wants to look at right now.

- **View state**: lives in the client, is allowed to differ between two open
  panels, and is not part of a snapshot.
- Changes nothing about routing, delivery or which Tasks exist.

## Task id

The stable identifier: `task-` plus hex. What the Router is given, what a
reference (`@task-…`) resolves to, what survives a restart.

## Title

A short human-readable stand-in, derived from the first line of the original
request and truncated.

- Not unique, not stable, not an identifier.
- **Allowed to be wrong-looking** in a way an id is not: the id is the truth, the
  title is a courtesy.
- Two places show it (sidebar row, panel row) and they must show the same string
  for the same Task, or the same Task appears to be two.

## Source (原始请求)

The user's words, verbatim and complete. Read-only. This is what the Router was
given and what a Task was created from — never the Router's summary of it.

## Needs human (待人工)

The Task cannot proceed without a person. A **derived** classification with more
than one cause:

- state `waiting` — the Worker asked a question;
- state `blocked` / `failed` — the work stopped;
- a pending **tool approval** — the Worker is alive and stuck on a permission
  prompt;
- a report carrying `attention` — the Worker posed a structured question even if
  the Task has not transitioned.

The last two do **not** change the Task's state, which is why "needs human" is
computed rather than stored.

## Attention question

The structured question a Worker asked (`latestReport.attention.question`), as
opposed to the prose in `latestReport.summary`.

Distinct because the panel shows it as a banner — a person has to read it to
answer. The summary is optional reading; the question is the blocking item.

## Slot

A concurrency permit. `maxWorkers` permits plus, by spec, one borrowable extra for
a message a human typed. A Task holds one while a Worker is working on it.

## Report

What a Worker says about a Task: `progress`, `waiting`, `ready`, `blocked`,
`failed`. A **terminal** report (`ready` / `blocked` / `failed`) releases the
Task's slot; `progress` and `waiting` do not.