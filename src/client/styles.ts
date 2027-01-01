/**
 * The panel's stylesheet, injected into the document by the Client entry.
 *
 * WHY A STRING: the bundle ships as ONE flat classic script (`lib/client.js`)
 * loaded by `window.__ModuleLoader__`; a sibling `.css` asset is never fetched
 * by that loader, so a stylesheet kept in `client.css` alone was simply dead
 * code — the panel rendered unstyled, which is exactly how it looked. Injecting
 * the text at apply time keeps the bundle to one file and still lets the rules
 * follow the theme, because every colour is a `--dsw-alias-*` token.
 *
 * Edit this file (not a separate .css) so there is one source of truth.
 */
export const STYLE_ELEMENT_ID = 'dsh-agent-orchestrator-panel-styles'

export const PANEL_CSS = `/*
 * Super Agent panel styling.
 *
 * Every colour comes from the Harness theme's alias tokens (\`--dsw-alias-*\`),
 * never a literal, so the panel follows the active light/dark theme and the
 * user's accent like the shipped surfaces do (dsh-context is styled the same
 * way). Fallbacks keep the panel readable if a token is absent in an older
 * build.
 */

.dsrw-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 1.5;
  /* The panel is a column inside a fixed-height main area: without an explicit
     box the task list simply overflowed and was clipped (tasks past the fold
     could not be reached at all). "height:100%" + "min-height:0" gives the
     scroll container a definite box; "overflow-y:auto" is what makes long
     lists reachable, and "box-sizing" keeps the padding inside that box. */
  box-sizing: border-box;
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  /* Keep the scrollbar from stealing width as it appears and reserve a stable
     gutter so cards do not shift sideways when the list grows. */
  scrollbar-gutter: stable;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--dsw-alias-border-l2) transparent;
}

/* Thin, theme-coloured scrollbars in engines that paint their own. */
.dsrw-panel::-webkit-scrollbar {
  width: 8px;
}

.dsrw-panel::-webkit-scrollbar-track {
  background: transparent;
}

.dsrw-panel::-webkit-scrollbar-thumb {
  background: var(--dsw-alias-border-l2);
  border-radius: 4px;
}

.dsrw-panel::-webkit-scrollbar-thumb:hover {
  background: var(--dsw-alias-label-tertiary, var(--dsw-alias-border-l2));
}

/* ---------------------------------------------------------------- header */

.dsrw-header {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dsrw-header-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

/* Brand lockup: mark, title, subtitle. A column so the title never reflows when
   the subtitle grows a character. */
.dsrw-brand {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}

.dsrw-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  margin-top: 1px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 12%, transparent);
  color: var(--dsw-alias-brand-primary, currentColor);
  flex: none;
}

.dsrw-labels {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.dsrw-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.25;
  letter-spacing: -0.01em;
  color: var(--dsw-alias-label-primary);
}

.dsrw-subtitle {
  display: flex;
  align-items: baseline;
  gap: 4px;
  font-size: 11px;
  line-height: 1.3;
  color: var(--dsw-alias-label-secondary, currentColor);
  opacity: 0.72;
}

.dsrw-subtitle-sep {
  opacity: 0.45;
}

/* Client bundle revision (diagnostic; see panel.tsx).
   Visible on purpose: a stale bundle and a broken transport both render an empty
   panel, and this is the only thing that tells them apart. Quiet enough to read
   as a version suffix rather than a badge. */
.dsrw-build {
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10.5px;
  font-weight: 400;
  letter-spacing: 0.03em;
  opacity: 0.45;
  transition: opacity 120ms ease;
}

.dsrw-subtitle:hover .dsrw-build {
  opacity: 0.85;
}

/* Header actions: icon buttons, no chrome until hovered. */
.dsrw-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

.dsrw-icon-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, currentColor);
  font-size: 11px;
  font-family: inherit;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}

.dsrw-icon-btn:hover:not([disabled]) {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent));
  color: var(--dsw-alias-label-primary);
}

.dsrw-icon-btn:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, currentColor);
  outline-offset: 1px;
}

.dsrw-icon-btn[disabled] {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsrw-icon-btn-on {
  color: var(--dsw-alias-brand-primary, currentColor);
}

/* The state dot on the notification toggle: hollow when off, filled when on. */
.dsrw-icon-btn-dot {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: transparent;
  box-shadow: inset 0 0 0 1px currentColor;
  opacity: 0.5;
}

.dsrw-icon-btn-on .dsrw-icon-btn-dot {
  background: var(--dsw-alias-brand-primary, currentColor);
  box-shadow: none;
  opacity: 1;
}

.dsrw-icon-btn-label {
  white-space: nowrap;
}

.dsrw-icon {
  flex: none;
  display: block;
}


/* Metrics: three quiet cells on one raised surface, like a stat strip. */
.dsrw-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.dsrw-metric {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  min-width: 0;
}

.dsrw-metric-label {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dsrw-metric-value {
  font-size: 15px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}

.dsrw-metric-quiet .dsrw-metric-value {
  color: var(--dsw-alias-label-secondary);
  font-weight: 500;
}

/* Needs-a-human is the one metric that must catch the eye when it is non-zero. */
.dsrw-metric-needs-human {
  border-color: var(--dsw-alias-state-warn-primary);
  background: var(--dsw-alias-bg-layer-1);
}

.dsrw-metric-needs-human .dsrw-metric-value {
  color: var(--dsw-alias-state-warn-primary);
}

/* ------------------------------------------------------------------ list */

.dsrw-tasks {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0;
  padding: 0 0 4px;
  list-style: none;
}

.dsrw-task {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  transition: border-color 120ms ease, background-color 120ms ease;
}

.dsrw-task:hover {
  border-color: var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
}

.dsrw-task-needs-human {
  border-color: var(--dsw-alias-state-warn-primary);
}

.dsrw-task-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

/* Status dot: the at-a-glance state, colour-coded by token. */
.dsrw-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  /* The colour is set per state below. A literal fallback follows every token
     because a token that is absent in the active theme would otherwise leave
     the dot transparent — which is exactly how it looked (an invisible dot). */
  /* A TOKEN first: the literal was the reason the dot ignored the theme. It
     remains only as the last-resort fallback inside the var(). */
  background: var(--dsw-alias-label-secondary, #94a3b8);
}

.dsrw-dot-running {
  background: var(--dsw-alias-brand-primary, #3b82f6);
}

.dsrw-dot-pending,
.dsrw-dot-waiting {
  background: var(--dsw-alias-state-warn-primary, #f59e0b);
}

.dsrw-dot-ready {
  background: var(--dsw-alias-state-success-primary, #22c55e);
}

.dsrw-dot-blocked {
  background: var(--dsw-alias-state-warn-primary, #f59e0b);
}

.dsrw-dot-failed {
  background: var(--dsw-alias-state-error-primary, #ef4444);
}

/* A stopped Task is finished and neutral: grey, still fully visible. */
.dsrw-dot-stopped {
  background: var(--dsw-alias-label-tertiary, #94a3b8);
}

.dsrw-task-id {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Badges: type is neutral, state takes its own token colour. */
.dsrw-badge {
  flex: none;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2);
  text-transform: lowercase;
}

/* State badges take their state colour for both text and border; the border
   follows \`currentColor\` so no colour-mix or extra variable is needed. */
.dsrw-badge-running {
  color: var(--dsw-alias-brand-primary, #3b82f6);
  border-color: currentColor;
}

.dsrw-badge-ready {
  color: var(--dsw-alias-state-success-primary, #22c55e);
  border-color: currentColor;
}

.dsrw-badge-waiting,
.dsrw-badge-blocked {
  color: var(--dsw-alias-state-warn-primary, #f59e0b);
  border-color: currentColor;
}

.dsrw-badge-failed {
  color: var(--dsw-alias-state-error-primary, #ef4444);
  border-color: currentColor;
}

.dsrw-task-elapsed {
  margin-left: auto;
  flex: none;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
}

/* Key/value rows: label first, value in mono where it is an identifier. */
.dsrw-task-worker,
.dsrw-task-source {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.dsrw-key {
  flex: none;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
}

.dsrw-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  word-break: break-all;
}

.dsrw-source-text {
  flex: 1 1 100%;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

/* The report summary is the panel's primary reading surface. */
.dsrw-task-summary {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
}

.dsrw-summary-text {
  display: block;
  white-space: pre-wrap;
  word-break: break-word;
}

/* --------------------------------------------------------------- actions */

.dsrw-task-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.dsrw-action {
  appearance: none;
  padding: 4px 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}

.dsrw-action:hover {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2));
  border-color: var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
}

.dsrw-action:active {
  background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-bg-layer-2));
}

.dsrw-action:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}

.dsrw-action-inline {
  margin-top: 6px;
}

/* ------------------------------------------------------------- empty/offline */

.dsrw-empty {
  margin: 0;
  padding: 24px 12px;
  border: 1px dashed var(--dsw-alias-border-l1);
  border-radius: 12px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  font-size: 12.5px;
}

.dsrw-offline {
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
}
/* A task chosen as the follow-up target: the next message goes to its Worker. */
.dsrw-task-selected {
  border-color: var(--dsw-alias-brand-primary, #3b82f6);
  box-shadow: 0 0 0 1px var(--dsw-alias-brand-primary, #3b82f6) inset;
}

.dsrw-selected-note {
  flex: none;
  font-size: 11px;
  color: var(--dsw-alias-brand-primary, #3b82f6);
}

.dsrw-action-on {
  border-color: var(--dsw-alias-brand-primary, #3b82f6);
  color: var(--dsw-alias-brand-primary, #3b82f6);
}

/* A disabled action states WHY instead of offering an action that cannot work
   (a stopped Task cannot receive a follow-up). */
.dsrw-action:disabled {
  cursor: not-allowed;
  opacity: 0.55;
  border-style: dashed;
}

.dsrw-action:disabled:hover {
  background: transparent;
  border-color: var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
}

/* Bulk cleanup sits between the title and the metric strip: a quiet row that
   only exists while there is a dead task to remove. */
/* Opt-in desktop notifications. Off by default and deliberately quiet: muted
   text, no colour, so it reads as a setting rather than a call to action. */
/* A secondary action: present, but not competing with the primary buttons. */
.dsrw-action-quiet {
  opacity: 0.7;
  font-size: 0.85em;
}
.dsrw-prune {
  display: flex;
  justify-content: flex-end;
}

/* Sidebar badge: how many tasks belong to one Session row. It sits in the
   row's trailing icon list, which the shipped sidebar hides while the row is
   hovered, so it must read at a glance without stealing the row's own action. */
.dsrw-badge-trailing {
  appearance: none;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 10.5px;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: color 120ms ease, border-color 120ms ease;
}

.dsrw-badge-trailing:hover {
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-border-l2);
}

/* Work is in flight. */
.dsrw-badge-trailing-active {
  color: var(--dsw-alias-brand-primary, #3b82f6);
  border-color: currentColor;
}

/* Someone is waiting on a human: the only state worth a loud colour. */
.dsrw-badge-trailing-needs {
  color: var(--dsw-alias-state-warn-primary, #f59e0b);
  border-color: currentColor;
}

.dsrw-badge-trailing:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}

/* Says how many tasks exist — the number the slot metrics do not carry. */
.dsrw-summary {
  margin: 0;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  font-variant-numeric: tabular-nums;
}

/* A Worker waiting on an approval looks busy otherwise: amber, because a human
   has to act before anything can continue. */
.dsrw-approval-note {
  font-size: 11.5px;
  color: var(--dsw-alias-state-warn-primary, #f59e0b);
}

/* Approve / reject sit beside the waiting notice, so the decision is where the
   problem is: a Worker cannot proceed and the conversation UI may be out of
   reach. */
.dsrw-approval-actions {
  display: inline-flex;
  gap: 6px;
  margin-left: 8px;
}
/* ---- slot occupancy ---- */
.dsrw-slot-bars {
  display: flex;
  gap: 2px;
  margin-top: 5px;
}

.dsrw-slot-bar {
  flex: 1 1 0;
  height: 3px;
  border-radius: 2px;
  background: var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 18%, transparent));
}

.dsrw-slot-bar-on {
  background: var(--dsw-alias-brand-primary, currentColor);
}

.dsrw-slot-track {
  position: relative;
  height: 3px;
  margin-top: 5px;
  border-radius: 2px;
  overflow: hidden;
  background: var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 18%, transparent));
}

.dsrw-slot-fill {
  display: block;
  height: 100%;
  border-radius: 2px;
  background: var(--dsw-alias-brand-primary, currentColor);
  transition: width 240ms ease;
}

/* ---- task card ---- */
.dsrw-task-rail {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  background: transparent;
}

.dsrw-rail-running { background: var(--dsw-alias-brand-primary, currentColor); }
.dsrw-rail-waiting { background: var(--dsw-alias-state-warn-primary, #d9930d); }
.dsrw-rail-blocked { background: var(--dsw-alias-state-warn-primary, #d9930d); }
.dsrw-rail-failed  { background: var(--dsw-alias-state-error-primary, #d93a3a); }
.dsrw-rail-ready   { background: var(--dsw-alias-state-success-primary, #2f9e44); }
.dsrw-rail-stopped { background: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 25%, transparent)); }
.dsrw-rail-pending { background: transparent; }

.dsrw-task-name {
  font-size: 13px;
  font-weight: 550;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.dsrw-task-tail {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

.dsrw-task-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, currentColor);
  opacity: 0.85;
}

.dsrw-copy {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 1px 3px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  opacity: 0.55;
  transition: opacity 120ms ease, background 120ms ease;
}

.dsrw-copy:hover {
  opacity: 1;
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 10%, transparent));
}

.dsrw-copy:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, currentColor);
  outline-offset: 1px;
}

.dsrw-badge-target {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 14%, transparent);
  color: var(--dsw-alias-brand-primary, currentColor);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 28%, transparent);
}

/* The running dot breathes: a still dot is indistinguishable from a dead Worker. */
@keyframes dsrw-pulse {
  0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, currentColor 45%, transparent); }
  50%      { box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 0%, transparent); }
}

.dsrw-dot-pulse {
  animation: dsrw-pulse 1.8s ease-out infinite;
}

/* Respect a stated preference: the dot still shows state, it just stops moving. */
@media (prefers-reduced-motion: reduce) {
  .dsrw-dot-pulse {
    animation: none;
  }
  .dsrw-slot-fill {
    transition: none;
  }
}

/* ---- approval banner ---- */
.dsrw-approval-banner {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d9930d) 32%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d9930d) 10%, transparent);
}

.dsrw-approval-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.dsrw-approval-summary {
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  color: var(--dsw-alias-label-primary);
  word-break: break-word;
  opacity: 0.9;
}

.dsrw-approval-reason {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, currentColor);
  word-break: break-word;
}

.dsrw-approval-preview {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 4px;
  border-top: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d9930d) 24%, transparent);
}

.dsrw-approval-preview-code {
  margin: 0;
  padding: 6px 8px;
  max-height: 220px;
  overflow: auto;
  border-radius: 5px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  line-height: 1.4;
  white-space: pre-wrap;
  word-break: break-word;
}

.dsrw-approval-disclaimer {
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
}

.dsrw-task-headline {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  word-break: break-word;
}

.dsrw-align {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  font-size: 12px;
  line-height: 1.45;
}

.dsrw-align-row {
  word-break: break-word;
}

.dsrw-align-key {
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, currentColor);
}

.dsrw-align-val {
  color: var(--dsw-alias-label-primary);
}

.dsrw-align-list {
  margin: 2px 0 0;
  padding-left: 18px;
  color: var(--dsw-alias-label-primary);
}

.dsrw-trimmed-note {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
}

.dsrw-approval-text {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
  min-width: 0;
}

.dsrw-approval-icon {
  display: inline-flex;
  color: var(--dsw-alias-state-warn-primary, #d9930d);
  flex: none;
}

.dsrw-approval-tool {
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  padding: 1px 5px;
  border-radius: 4px;
  background: color-mix(in srgb, currentColor 10%, transparent);
}

.dsrw-approval-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

.dsrw-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 9px;
  border-radius: 6px;
  border: 1px solid transparent;
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease, opacity 120ms ease;
}

.dsrw-btn[disabled] {
  opacity: 0.55;
  cursor: default;
}

.dsrw-btn-approve {
  background: var(--dsw-alias-brand-primary, currentColor);
  color: var(--dsw-alias-label-inverse, #fff);
}

.dsrw-btn-approve:hover:not([disabled]) {
  filter: brightness(1.06);
}

.dsrw-btn-reject {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93a3a) 55%, transparent);
  color: var(--dsw-alias-state-error-primary, #d93a3a);
  background: transparent;
}

.dsrw-btn-reject:hover:not([disabled]) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93a3a) 10%, transparent);
}

/* ---- attention (waiting) banner ---- */
.dsrw-attention-banner {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 26%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 8%, transparent);
}

.dsrw-attention-icon {
  display: inline-flex;
  margin-top: 1px;
  color: var(--dsw-alias-brand-primary, currentColor);
  flex: none;
}

.dsrw-attention-body {
  min-width: 0;
}

.dsrw-attention-label {
  display: block;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  opacity: 0.7;
  color: var(--dsw-alias-brand-primary, currentColor);
}

.dsrw-attention-question {
  margin: 2px 0 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--dsw-alias-label-primary);
}
/* ---- filter strip ---- */
.dsrw-filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 10px 0 6px;
}

.dsrw-filter-tabs {
  display: inline-flex;
  padding: 2px;
  gap: 2px;
  border-radius: 7px;
  background: color-mix(in srgb, currentColor 7%, transparent);
}

.dsrw-filter-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, currentColor);
  font-family: inherit;
  font-size: 11.5px;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}

.dsrw-filter-tab:hover {
  color: var(--dsw-alias-label-primary);
}

.dsrw-filter-tab-on {
  background: var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 0%, transparent));
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 1px 2px color-mix(in srgb, #000 12%, transparent);
}

.dsrw-filter-count {
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  opacity: 0.65;
}

.dsrw-filter-total {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, currentColor);
  opacity: 0.8;
  white-space: nowrap;
}
/* ---- action bar: read on the left, end on the right ---- */
.dsrw-task-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
}

.dsrw-actions-left,
.dsrw-actions-right {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

/* Ending a Task is the heavier choice, so it sits apart and reads red on hover. */
.dsrw-actions-right .dsrw-action:hover {
  color: var(--dsw-alias-state-error-primary, #d93a3a);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93a3a) 35%, transparent);
}
/* ---- polish pass ---- */

/* The card's own padding already ends the rail, but the rail must reach the
   rounded corners: the card is the positioning context and clips it. */
.dsrw-task {
  overflow: hidden;
  padding-left: 14px;
  gap: 0;
}

.dsrw-task-head {
  gap: 7px;
}

/* The name takes the row; the tail never shrinks. */
.dsrw-task-name {
  flex: 1 1 auto;
}

/* Badge families: type is neutral, state carries the colour. */
.dsrw-badge-type {
  text-transform: lowercase;
  letter-spacing: 0.01em;
  opacity: 0.8;
}

.dsrw-badge-state {
  font-variant-numeric: tabular-nums;
}

/* The elapsed time is the quietest thing on the row. */
.dsrw-task-elapsed {
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  opacity: 0.6;
  min-width: 2.4em;
  text-align: right;
}

/* A row that needs a person is legible as such before reading anything. */
.dsrw-task-needs-human {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d9930d) 42%, transparent);
}

/* The armed row is the one the next message goes to; it should read as chosen,
   not merely bordered. */
.dsrw-task-selected {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 55%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 6%, var(--dsw-alias-bg-layer-1));
}

/* Drawers: bounded, monospace, scrollable — a 4000-character request must not
   push the rest of the panel off screen. */
.dsrw-task-source {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, currentColor 4%, transparent);
}

.dsrw-source-text {
  max-height: 180px;
  overflow-y: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, currentColor);
}

.dsrw-key {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  opacity: 0.55;
}

/* The list breathes: cards need room from each other, not just from the border. */
.dsrw-tasks {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 0;
  margin: 0;
  list-style: none;
}

@media (prefers-reduced-motion: reduce) {
  .dsrw-task,
  .dsrw-copy,
  .dsrw-icon-btn,
  .dsrw-badge {
    transition: none;
  }
}
/* The drawer's header row: label on the left, a way out on the right. */
.dsrw-source-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dsrw-drawer-close {
  border: 0;
  background: transparent;
  padding: 1px 4px;
  border-radius: 4px;
  color: var(--dsw-alias-label-secondary, currentColor);
  font-family: inherit;
  font-size: 10.5px;
  cursor: pointer;
  opacity: 0.7;
  transition: opacity 120ms ease, background 120ms ease;
}

.dsrw-drawer-close:hover {
  opacity: 1;
  background: color-mix(in srgb, currentColor 9%, transparent);
}

/* With the attention banner above it, the summary is context: one line. */
.dsrw-task-summary-line .dsrw-summary-text {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Buttons carry icons now; the label keeps its spacing. */
.dsrw-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

/* Independent read-only final review card section (v1.4). */
.dsrw-review {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, currentColor 3%, transparent);
  font-size: 12px;
}

.dsrw-review-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dsrw-review-label {
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.dsrw-review-model {
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, currentColor);
}

.dsrw-badge-review-passed,
.dsrw-review-hetero {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 14%, transparent);
  color: var(--dsw-alias-state-success-primary, #16a34a);
}

.dsrw-badge-review-issues,
.dsrw-review-warn {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 16%, transparent);
  color: var(--dsw-alias-state-warn-primary, #d97706);
}

.dsrw-badge-review-failed {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 15%, transparent);
  color: var(--dsw-alias-state-error-primary, #dc2626);
}

.dsrw-badge-review-running,
.dsrw-badge-review-pending {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 14%, transparent);
  color: var(--dsw-alias-brand-primary, currentColor);
}

.dsrw-badge-review-cancelled,
.dsrw-badge-review-stale {
  opacity: 0.7;
}

.dsrw-review-error {
  color: var(--dsw-alias-state-error-primary, #dc2626);
  font-size: 11.5px;
}

.dsrw-review-summary {
  color: var(--dsw-alias-label-secondary, currentColor);
  line-height: 1.45;
}

.dsrw-review-findings {
  margin: 4px 0 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dsrw-review-finding {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: baseline;
  font-size: 11.5px;
}

.dsrw-review-sev {
  font-weight: 600;
}

.dsrw-review-loc {
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  opacity: 0.85;
}

.dsrw-review-ev {
  flex-basis: 100%;
  font-size: 11px;
  opacity: 0.8;
  padding-left: 4px;
}

/* Triggers & Journal observability status strip (v1.4/v1.5). */
.dsrw-obs-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.dsrw-obs-pill {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, currentColor 4%, transparent);
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, currentColor);
}

.dsrw-obs-key {
  font-weight: 600;
  color: var(--dsw-alias-label-primary, currentColor);
}

.dsrw-obs-warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d9930d) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d9930d) 10%, transparent);
  color: var(--dsw-alias-state-warn-primary, #d97706);
}

.dsrw-obs-error {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 10%, transparent);
  color: var(--dsw-alias-state-error-primary, #dc2626);
}

.dsrw-obs-err-tag {
  font-weight: 600;
}

.dsrw-evo {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 4px 0 12px;
}

.dsrw-evo-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.dsrw-evo-hint,
.dsrw-evo-empty {
  margin: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}

.dsrw-evo-err {
  margin: 0;
  font-size: 12px;
  color: var(--dsw-alias-state-error-primary, #dc2626);
}

.dsrw-evo-notice {
  margin: 0;
  font-size: 12px;
  color: var(--dsw-alias-brand-primary, #3b82f6);
}

.dsrw-evo-history > summary {
  cursor: pointer;
  margin-bottom: 6px;
}

.dsrw-evo-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dsrw-evo-heading {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.dsrw-evo-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dsrw-evo-card,
.dsrw-evo-stat-row {
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dsrw-evo-stat-row {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
}

.dsrw-evo-card-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.dsrw-evo-tag {
  font-size: 11px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.dsrw-evo-status {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
}

.dsrw-evo-status-active,
.dsrw-evo-status-applied {
  color: var(--dsw-alias-state-success-primary, #16a34a);
  border-color: currentColor;
}

.dsrw-evo-status-canary {
  color: var(--dsw-alias-brand-primary, #3b82f6);
  border-color: currentColor;
}

.dsrw-evo-status-rolled_back {
  color: var(--dsw-alias-state-error-primary, #dc2626);
  border-color: currentColor;
}

.dsrw-evo-stat {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}

.dsrw-evo-rule {
  margin: 0;
  font-size: 12.5px;
  color: var(--dsw-alias-label-primary);
}

.dsrw-evo-why,
.dsrw-evo-ev {
  margin: 0;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}

.dsrw-evo-actions {
  display: flex;
  gap: 6px;
  margin-top: 4px;
  flex-wrap: wrap;
}
`
