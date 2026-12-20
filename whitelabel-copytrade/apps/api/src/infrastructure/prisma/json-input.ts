import type { Prisma } from '@prisma/client';

/**
 * Helpers for Prisma `Json` columns.
 *
 * Writing: `jsonInput` and `jsonObjectInput` turn an in-memory value into something Prisma accepts as an
 * `InputJsonValue` / `InputJsonObject`, so a repository never casts a domain object straight into a column.
 * Reading: `jsonObject` narrows a column value of unknown shape to a plain object.
 *
 * The conversion follows `JSON.stringify` (`toJSON` is honoured, so a `Date` becomes an ISO string;
 * `undefined`, functions and symbols are dropped from objects and become `null` in arrays; `NaN`/`Infinity`
 * become `null`) with five differences that matter for a financial store:
 *   - a `Prisma.Decimal` becomes its plain-notation string (`0.000000123`), not `toJSON`'s exponent form
 *     (`1.23e-7`), so a stored amount still matches a fixed-point pattern and reads the same to a human;
 *   - a `bigint` becomes its decimal string instead of throwing;
 *   - a `Map` or `Set` keeps its entries instead of silently collapsing to `{}`;
 *   - an `Error` keeps `name` and `message` (never the stack) instead of collapsing to `{}`;
 *   - a circular structure, or one nested deeper than `MAX_DEPTH`, throws instead of being truncated, because
 *     a half-written audit or ledger record is worse than a refused write.
 * A `__proto__` key is dropped so a caller-controlled object cannot reach the prototype of the stored value.
 */

/** Deepest nesting a column value may have. Real payloads are a handful of levels deep. */
export const JSON_INPUT_MAX_DEPTH = 64;

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** A plain object: `{}`, `Object.create(null)` or one built in another realm; never a class instance. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/** A decimal.js value (what `Prisma.Decimal` is), recognised by shape so no runtime import of Prisma is needed. */
interface DecimalLike {
  toFixed(): string;
  isFinite(): boolean;
}

function isDecimalLike(value: object): value is DecimalLike {
  const candidate = value as Partial<Record<keyof DecimalLike | 'toDecimalPlaces', unknown>>;
  return (
    typeof candidate.toFixed === 'function' &&
    typeof candidate.toDecimalPlaces === 'function' &&
    typeof candidate.isFinite === 'function'
  );
}

function toJson(value: unknown, ancestors: object[], depth: number): Json | undefined {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'bigint':
      return value.toString();
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
    default:
      break;
  }
  if (value === null) return null;

  const node = value as object;
  if (depth > JSON_INPUT_MAX_DEPTH) {
    throw new RangeError(`Cannot store a JSON value nested deeper than ${JSON_INPUT_MAX_DEPTH} levels`);
  }
  if (ancestors.includes(node)) {
    throw new TypeError('Cannot store a circular structure in a JSON column');
  }

  ancestors.push(node);
  try {
    if (isDecimalLike(node)) return node.isFinite() ? node.toFixed() : null;

    // `toJSON` next, exactly as JSON.stringify does: Date -> ISO string, Buffer -> object, a custom toJSON.
    const toJSON = (node as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      const converted: unknown = (toJSON as () => unknown).call(node);
      if (converted !== node) return toJson(converted, ancestors, depth + 1);
    }

    if (Array.isArray(node)) {
      return node.map((item) => toJson(item, ancestors, depth + 1) ?? null);
    }
    if (node instanceof Set) {
      return Array.from(node, (item) => toJson(item, ancestors, depth + 1) ?? null);
    }
    if (node instanceof Map) {
      return entriesToObject(Array.from(node.entries(), ([key, item]): [string, unknown] => [String(key), item]), ancestors, depth);
    }
    if (node instanceof Error) {
      return { name: node.name, message: node.message };
    }
    return entriesToObject(Object.entries(node), ancestors, depth);
  } finally {
    ancestors.pop();
  }
}

function entriesToObject(entries: Array<[string, unknown]>, ancestors: object[], depth: number): { [key: string]: Json } {
  const out: { [key: string]: Json } = {};
  for (const [key, item] of entries) {
    if (key === '__proto__') continue;
    const json = toJson(item, ancestors, depth + 1);
    if (json !== undefined) out[key] = json;
  }
  return out;
}

/**
 * Any value -> a Prisma `Json` input. A top-level `null`/`undefined` becomes `{}`: none of the columns this is
 * written to is nullable, and a caller that wants SQL NULL has to say so with `Prisma.DbNull` itself.
 */
export function jsonInput(value: unknown): Prisma.InputJsonValue {
  const json = toJson(value, [], 0);
  return (json === undefined || json === null ? {} : json) as Prisma.InputJsonValue;
}

/** Like `jsonInput`, for a column that holds an object: anything that is not an object becomes `{}`. */
export function jsonObjectInput(value: unknown): Prisma.InputJsonObject {
  const json = toJson(value, [], 0);
  return (isPlainObject(json) ? json : {}) as Prisma.InputJsonObject;
}

/**
 * A column value -> a plain object, `{}` when it is anything else (null, an array, a scalar, a class instance).
 * A plain object is returned as it is, not copied: a caller that mutates the result copies it first.
 */
export function jsonObject(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}
