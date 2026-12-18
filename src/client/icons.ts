/**
 * The panel's icons.
 *
 * Inline SVG only: the redesign's hard constraint is zero dependencies, and a
 * plugin bundle that pulls an icon package into the browser for eleven glyphs is
 * a bad trade. Each factory returns `createElement` output so the panel can nest
 * them inside its own tree without JSX.
 *
 * All of them are `aria-hidden`: every icon here sits next to a text label or
 * inside a button that already carries one. An icon that means something on its
 * own would need a title, and none of these do.
 */

/**
 * The subset of `createElement` the icons need.
 *
 * The return type is `unknown` rather than `ReactElement`: the panel passes its
 * own `h`, whose signature is loose, and narrowing here would reject it.
 */
type H = (type: unknown, props?: unknown, ...children: unknown[]) => unknown

/** Shared attributes: 14px, currentColor, no pointer events. */
const base = (size: number): Record<string, unknown> => ({
  width: size,
  height: size,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
  focusable: 'false',
  className: 'dsrw-icon',
})

/** The panel title mark: stacked layers, the Router/Worker idea. */
export const IconLayers = (h: H, size = 14): unknown =>
  h('svg', base(size), [
    h('path', { key: 'a', d: 'M8 2 2 5.2 8 8.4l6-3.2z' }),
    h('path', { key: 'b', d: 'M2 8.4 8 11.6l6-3.2' }),
    h('path', { key: 'c', d: 'M2 11.4 8 14.6l6-3.2' }),
  ])

/** Desktop notifications. */
export const IconBell = (h: H, size = 14): unknown =>
  h('svg', base(size), [
    h('path', { key: 'a', d: 'M4.5 6.5a3.5 3.5 0 0 1 7 0c0 3 1 4 1 4H3.5s1-1 1-4z' }),
    h('path', { key: 'b', d: 'M6.8 13a1.4 1.4 0 0 0 2.4 0' }),
  ])

/** Remove / clean up. */
export const IconTrash = (h: H, size = 14): unknown =>
  h('svg', base(size), [
    h('path', { key: 'a', d: 'M2.8 4.3h10.4' }),
    h('path', { key: 'b', d: 'M6 4.3V3a.8.8 0 0 1 .8-.8h2.4A.8.8 0 0 1 10 3v1.3' }),
    h('path', { key: 'c', d: 'M4.2 4.3 4.9 13a.8.8 0 0 0 .8.7h4.6a.8.8 0 0 0 .8-.7l.7-8.7' }),
  ])

/** Open the Worker session (navigation away). */
export const IconExternal = (h: H, size = 14): unknown =>
  h('svg', base(size), [
    h('path', { key: 'a', d: 'M9.2 2.8H13v3.8' }),
    h('path', { key: 'b', d: 'M13 2.8 8 7.8' }),
    h('path', { key: 'c', d: 'M12 9.8v3a.8.8 0 0 1-.8.8H3.6a.8.8 0 0 1-.8-.8V5.2a.8.8 0 0 1 .8-.8h3' }),
  ])

/** Arm this Task as the follow-up target. */
export const IconTarget = (h: H, size = 14): unknown =>
  h('svg', base(size), [
    h('circle', { key: 'a', cx: 8, cy: 8, r: 5.2 }),
    h('circle', { key: 'b', cx: 8, cy: 8, r: 2 }),
    h('path', { key: 'c', d: 'M8 1.4v1.6M8 13v1.6M1.4 8H3M13 8h1.6' }),
  ])

/** Stop the running Task. */
export const IconStop = (h: H, size = 14): unknown =>
  h('svg', base(size), [h('rect', { key: 'a', x: 4.2, y: 4.2, width: 7.6, height: 7.6, rx: 1.4 })])

/** The original request. */
export const IconDoc = (h: H, size = 14): unknown =>
  h('svg', base(size), [
    h('path', { key: 'a', d: 'M4 1.9h5.2L12.5 5.2V14a.8.8 0 0 1-.8.8H4a.8.8 0 0 1-.8-.8V2.7a.8.8 0 0 1 .8-.8z' }),
    h('path', { key: 'b', d: 'M9.2 1.9v3.3H12.5' }),
    h('path', { key: 'c', d: 'M5.8 8h4.4M5.8 10.6h3' }),
  ])

/** A warning: a pending approval, or a Task that needs a decision. */
export const IconWarn = (h: H, size = 14): unknown =>
  h('svg', base(size), [
    h('path', { key: 'a', d: 'M8 2.2 14 13H2z' }),
    h('path', { key: 'b', d: 'M8 6.3v3.1' }),
    h('path', { key: 'c', d: 'M8 11.2v.1' }),
  ])

/** Copy the task id. */
export const IconCopy = (h: H, size = 14): unknown =>
  h('svg', base(size), [
    h('rect', { key: 'a', x: 5.6, y: 5.6, width: 8.2, height: 8.2, rx: 1.2 }),
    h('path', { key: 'b', d: 'M10.4 5.6V3.4a1.2 1.2 0 0 0-1.2-1.2H3.4a1.2 1.2 0 0 0-1.2 1.2v5.8a1.2 1.2 0 0 0 1.2 1.2h2.2' }),
  ])

/** Approve a pending tool call. */
export const IconCheck = (h: H, size = 14): unknown =>
  h('svg', base(size), [h('path', { key: 'a', d: 'M3.2 8.4 6.4 11.6 12.8 4.8' })])

/** Reject a pending tool call. */
export const IconX = (h: H, size = 14): unknown =>
  h('svg', base(size), [h('path', { key: 'a', d: 'M4 4l8 8M12 4l-8 8' })])

/** Independent read-only review. */
export const IconReview = (h: H, size = 14): unknown =>
  h('svg', base(size), [
    h('circle', { key: 'a', cx: 7, cy: 7, r: 4.5 }),
    h('path', { key: 'b', d: 'M10.4 10.4 13.6 13.6' }),
    h('path', { key: 'c', d: 'M5.3 7.1 6.6 8.4 8.9 5.8' }),
  ])

/** Focus / Quiet mode toggle. */
export const IconMoon = (h: H, size = 14): unknown =>
  h('svg', base(size), [
    h('path', { key: 'a', d: 'M12.6 9.8A5.4 5.4 0 0 1 6.2 3.4a5.5 5.5 0 1 0 6.4 6.4z' }),
  ])

/** Push buffered P1 digests immediately. */
export const IconSend = (h: H, size = 14): unknown =>
  h('svg', base(size), [
    h('path', { key: 'a', d: 'M13.6 2.4 7.2 8.8' }),
    h('path', { key: 'b', d: 'M13.6 2.4 9.6 13.6 7.2 8.8 2.4 6.4z' }),
  ])