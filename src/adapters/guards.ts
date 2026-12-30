// Guards for JSON from outside: what Mergify, `gh` and Orca's storage answer. Hand-written, because a
// schema library would force a bundle step.
import type { Health, Impact } from '../domain/test-health.ts'

export type Guard<T> = (value: unknown) => value is T

export const isString = (value: unknown): value is string => typeof value === 'string'
export const isNumber = (value: unknown): value is number => typeof value === 'number'
export const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean'
export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

export function nullable<T>(guard: Guard<T>): Guard<T | null> {
  return (value): value is T | null => value === null || guard(value)
}

/** For a field that may be absent. */
export function optional<T>(guard: Guard<T>): Guard<T | undefined> {
  return (value): value is T | undefined => value === undefined || guard(value)
}

export function arrayOf<T>(guard: Guard<T>): Guard<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.every(guard)
}

export function recordOf<T>(guard: Guard<T>): Guard<Record<string, T>> {
  return (value): value is Record<string, T> => isObject(value) && Object.values(value).every(guard)
}

/** The mapped type makes the compiler ask for a guard on every field of `T`. */
export function shape<T>(fields: { [K in keyof T]-?: Guard<T[K]> }): Guard<T> {
  return (value): value is T => isObject(value) && Object.entries<Guard<unknown>>(fields).every(([name, guard]) => guard(value[name]))
}

/** As `shape`, for a union told apart by `kind`: one set of fields per member. */
export function byKind<T extends { kind: string }>(members: { [K in T['kind']]: Guard<Extract<T, { kind: K }>> }): Guard<T> {
  return (value): value is T =>
    isObject(value) && isString(value.kind) && Object.hasOwn(members, value.kind) && (members as Record<string, Guard<T>>)[value.kind]?.(value) === true
}

/** The record type makes the compiler ask for every member of the union. */
export function oneOf<T extends string>(members: Record<T, true>): Guard<T> {
  return (value): value is T => isString(value) && Object.hasOwn(members, value)
}

export function literal<T extends string>(expected: T): Guard<T> {
  return (value): value is T => value === expected
}

export const isHealth = oneOf<Health>({ healthy: true, flaky: true, broken: true, dormant: true })
export const isImpact = oneOf<Impact>({ low: true, medium: true, high: true })

/** Undefined, which no guard of a whole answer accepts, when the text is not JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
