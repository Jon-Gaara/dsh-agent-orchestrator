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
export const STYLE_ELEMENT_ID = 'dsh-router-worker-panel-styles'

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
}

/* ---------------------------------------------------------------- header */

.dsrw-header {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dsrw-header-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.dsrw-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--dsw-alias-label-primary);
}

/* Client bundle revision marker (diagnostic; see panel.tsx). */
.dsrw-build {
  margin-left: 6px;
  font-size: 10px;
  font-weight: 400;
  opacity: 0.4;
  letter-spacing: 0.04em;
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
  padding: 0;
  list-style: none;
}

.dsrw-task {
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
  background: var(--dsw-alias-state-idle-primary);
}

.dsrw-dot-running {
  background: var(--dsw-alias-brand-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent);
}

.dsrw-dot-pending,
.dsrw-dot-waiting {
  background: var(--dsw-alias-state-warn-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-warn-primary) 18%, transparent);
}

.dsrw-dot-ready {
  background: var(--dsw-alias-state-success-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent);
}

.dsrw-dot-blocked {
  background: var(--dsw-alias-state-warn-primary);
}

.dsrw-dot-failed {
  background: var(--dsw-alias-state-error-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-error-primary) 18%, transparent);
}

.dsrw-dot-stopped {
  background: var(--dsw-alias-state-idle-primary);
  opacity: 0.6;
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

.dsrw-badge-running {
  color: var(--dsw-alias-brand-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent);
}

.dsrw-badge-ready {
  color: var(--dsw-alias-state-success-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 35%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
}

.dsrw-badge-waiting,
.dsrw-badge-blocked {
  color: var(--dsw-alias-state-warn-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent);
}

.dsrw-badge-failed {
  color: var(--dsw-alias-state-error-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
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
}`
