/**
 * Lossless-JSON normalization for tool RESULTS.
 *
 * DSH validates every tool result against a lossless-JSON rule before it
 * reaches the model: at any depth, `undefined`, `NaN`, `±Infinity`, `-0`, a
 * non-plain object (class instance, Date, Map), a symbol key, a non-enumerable
 * property, or a sparse array makes the whole result invalid, and the model
 * sees only a generic
 *
 *   invalid output: value is not lossless JSON
 *
 * instead of the real answer — which is exactly how `router_route` appeared
 * broken "for every argument combination": its result objects carried
 * `sourceRef: undefined` whenever the model omitted the field, so the tool
 * threw away every decision before anyone could read it.
 *
 * Rather than chase each construction site, tool results pass through this
 * normalizer, which maps anything JSON-lossy onto a faithful JSON value:
 *
 * - `undefined` — omitted from objects, `null` in arrays (a JSON array has no
 *   holes, and omitting an element would shift every later index);
 * - non-finite numbers — `null` (`JSON.stringify` would silently write `null`);
 * - `-0` — `0`;
 * - non-plain objects — their JSON projection, or `null` when they carry none;
 * - symbol keys and non-enumerable properties — dropped (they cannot be JSON);
 * - cycles — `null` at the point of repetition.
 *
 * Deep-copying also detaches the result from live store state, so a later
 * mutation cannot change what was already reported.
 */

/** Objects whose prototype is `Object.prototype` or `null` serialize as-is. */
const isPlainObject = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Project `value` onto a lossless JSON value.
 *
 * @param value - any tool result (or a piece of one).
 * @returns the equivalent value that crosses JSON without coercion.
 */
export function toLosslessJson(value: unknown): unknown {
  const normalized = visit(value, new Set<object>())
  return normalized === undefined ? null : normalized
}

function visit(value: unknown, ancestors: Set<object>): unknown {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value
    case 'number':
      // `-0` is distinct from `0` through `Object.is`, which the checker uses.
      return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null
    case 'undefined':
    case 'function':
    case 'symbol':
    case 'bigint':
      return undefined
    default:
      break
  }
  const object = value as object
  if (ancestors.has(object)) return null
  ancestors.add(object)
  try {
    if (Array.isArray(object)) {
      const out = new Array<unknown>(object.length)
      for (let index = 0; index < object.length; index++) {
        // A hole becomes `null`: keeping the index keeps positional meaning.
        let present = false
        let rawItem: unknown
        try {
          present = index in object
          if (present) rawItem = (object as unknown[])[index]
        } catch {
          present = false
        }
        out[index] = present ? visit(rawItem, ancestors) ?? null : null
      }
      return out
    }
    if (!isPlainObject(object)) {
      // A Date, Map, class instance — keep its JSON projection when it has one.
      const projected = jsonProjection(object)
      return projected === undefined ? null : projected
    }
    const out: Record<string, unknown> = {}
    let keys: string[]
    try {
      keys = Object.keys(object)
    } catch {
      return null
    }
    for (const key of keys) {
      let rawVal: unknown
      try {
        const descriptor = Object.getOwnPropertyDescriptor(object, key)
        if (descriptor?.enumerable !== true) continue
        rawVal = (object as Record<string, unknown>)[key]
      } catch {
        continue
      }
      const normalized = visit(rawVal, ancestors)
      // An `undefined` member is omitted: JSON has no such value, and keeping
      // the key with `undefined` is what invalidates the whole result.
      if (normalized !== undefined) {
        // out['__proto__'] = x invokes the setter and REPLACES the prototype,
        // dropping the key and corrupting the object (which then fails the
        // lossless check). Define it as an own property instead.
        if (key === '__proto__') {
          Object.defineProperty(out, key, {
            value: normalized, enumerable: true, writable: true, configurable: true,
          })
        } else {
          out[key] = normalized
        }
      }
    }
    return out
  } finally {
    ancestors.delete(object)
  }
}

/** JSON projection of a non-plain object, if one exists. */
function jsonProjection(object: object): unknown {
  try {
    const text = JSON.stringify(object)
    if (typeof text !== 'string') return undefined
    const parsed: unknown = JSON.parse(text)
    // Re-normalize: a projection can still contain undefined-producing holes.
    return parsed === null ? null : visit(parsed, new Set<object>())
  } catch {
    return undefined
  }
}

/**
 * Whether a value satisfies DSH's lossless-JSON rule.
 *
 * Mirrors the host checker exactly (plain objects only, own enumerable string
 * keys, dense arrays over `Array.prototype`, finite non-`-0` numbers). Tool code
 * and tests use it to prove a result will not be rejected before it reaches the
 * model. It must NOT reuse {@link toLosslessJson}: that function's job is to
 * repair a value, so it always returns something.
 */
export function isLosslessJson(value: unknown): boolean {
  return checkLossless(value, new Set<object>())
}

function checkLossless(value: unknown, ancestors: Set<object>): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (typeof value !== 'object') return false
  const object = value as object
  if (ancestors.has(object)) return false
  ancestors.add(object)
  try {
    if (Array.isArray(object)) {
      if (Object.getPrototypeOf(object) !== Array.prototype) return false
      // Dense: exactly the indices plus `length`.
      if (Reflect.ownKeys(object).length !== object.length + 1) return false
      for (let index = 0; index < object.length; index++) {
        if (!Object.hasOwn(object, index)) return false
        if (!checkLossless((object as unknown[])[index], ancestors)) return false
      }
      return true
    }
    const proto = Object.getPrototypeOf(object)
    if (proto !== Object.prototype && proto !== null) return false
    for (const key of Reflect.ownKeys(object)) {
      if (typeof key !== 'string') return false
      if (Object.getOwnPropertyDescriptor(object, key)?.enumerable !== true) return false
      if (!checkLossless((object as Record<string, unknown>)[key], ancestors)) return false
    }
    return true
  } finally {
    ancestors.delete(object)
  }
}