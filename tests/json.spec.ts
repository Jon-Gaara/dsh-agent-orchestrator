import { describe, it, expect } from 'vitest'
import { toLosslessJson, isLosslessJson } from '../src/core/json.ts'

describe('lossless JSON normalization', () => {
  // The host rejects a result that is not losslessly JSON-compatible, and the
  // model then sees only `invalid output: value is not lossless JSON`. These
  // cases are the ones a tool result actually hits: optional Task fields
  // (`undefined`), a Date in a report, a Map, a hole in an array.
  it('omits undefined object members instead of carrying them', () => {
    const value = toLosslessJson({ a: 1, b: undefined, c: { d: undefined, e: 'x' } })
    expect(value).toEqual({ a: 1, c: { e: 'x' } })
    expect(isLosslessJson(value)).toBe(true)
  })

  it('keeps array positions by mapping undefined to null', () => {
    const value = toLosslessJson([1, undefined, 3])
    expect(value).toEqual([1, null, 3])
    expect(isLosslessJson(value)).toBe(true)
  })

  it('repairs non-finite numbers and negative zero', () => {
    const value = toLosslessJson({ nan: NaN, inf: Infinity, ninf: -Infinity, neg: -0, ok: 1.5 })
    expect(value).toEqual({ nan: null, inf: null, ninf: null, neg: 0, ok: 1.5 })
    expect(isLosslessJson(value)).toBe(true)
  })

  it('projects non-plain objects (Date, Map, class instance) to JSON', () => {
    class Point { constructor(public x: number, public y: number) {} }
    const value = toLosslessJson({
      at: new Date('2026-01-02T03:04:05.000Z'),
      map: new Map([['k', 'v']]),
      point: new Point(1, 2),
      fn: () => 1,
    }) as Record<string, unknown>
    expect(value.at).toBe('2026-01-02T03:04:05.000Z')
    expect(value.map).toEqual({})
    expect(value.point).toEqual({ x: 1, y: 2 })
    expect('fn' in value).toBe(false)
    expect(isLosslessJson(value)).toBe(true)
  })

  it('breaks cycles instead of overflowing', () => {
    const cyclic: Record<string, unknown> = { name: 'root' }
    cyclic.self = cyclic
    const value = toLosslessJson(cyclic)
    expect(value).toEqual({ name: 'root', self: null })
    expect(isLosslessJson(value)).toBe(true)
  })

  it('detects the values the host rejects', () => {
    expect(isLosslessJson(undefined)).toBe(false)
    expect(isLosslessJson({ a: undefined })).toBe(false)
    expect(isLosslessJson([1, , 3])).toBe(false) // sparse
    expect(isLosslessJson(new Date())).toBe(false)
    expect(isLosslessJson({ n: NaN })).toBe(false)
    expect(isLosslessJson({ z: -0 })).toBe(false)
    expect(isLosslessJson({ s: Symbol('x') })).toBe(false)
  })

  it('accepts ordinary tool-result shapes unchanged', () => {
    const task = { id: 't1', state: 'running', assignments: [], source: { ref: 'm1', text: 'go' } }
    expect(isLosslessJson(task)).toBe(true)
    expect(toLosslessJson({ tasks: [task] })).toEqual({ tasks: [task] })
  })

  // `out['__proto__'] = x` invokes the setter: the key vanishes and the object's
  // prototype is replaced, which then fails the lossless check.
  it('keeps __proto__ as an own key instead of replacing the prototype', () => {
    const value = JSON.parse('{"__proto__": {"a": 1}, "b": 2}')
    const out = toLosslessJson(value) as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(out.b).toBe(2)
    expect(isLosslessJson(out)).toBe(true)
  })
})
