import { Prisma } from '@prisma/client';
import { JSON_INPUT_MAX_DEPTH, jsonInput, jsonObject, jsonObjectInput } from './json-input';

describe('jsonInput', () => {
  it('keeps scalars, nested objects and arrays as they are', () => {
    const value = { a: 1, b: 'x', c: true, d: null, e: [1, 'y', { f: 2 }], g: { h: { i: 3 } } };
    expect(jsonInput(value)).toEqual(value);
  });

  it('drops undefined, functions and symbols from objects and turns them into null inside arrays', () => {
    const result = jsonInput({ keep: 1, gone: undefined, fn: () => 1, sym: Symbol('s'), list: [undefined, () => 1, 2] });
    expect(result).toEqual({ keep: 1, list: [null, null, 2] });
    expect(Object.keys(result as object)).toEqual(['keep', 'list']);
  });

  it('turns non-finite numbers into null, as JSON.stringify does', () => {
    expect(jsonInput({ a: NaN, b: Infinity, c: -Infinity, d: 0 })).toEqual({ a: null, b: null, c: null, d: 0 });
  });

  it('stores a bigint as its decimal string instead of throwing', () => {
    expect(jsonInput({ amount: 12345678901234567890n })).toEqual({ amount: '12345678901234567890' });
  });

  it('stores a Date as an ISO string and an invalid Date as null', () => {
    const when = new Date('2026-01-02T03:04:05.678Z');
    expect(jsonInput({ when, bad: new Date('nope') })).toEqual({ when: '2026-01-02T03:04:05.678Z', bad: null });
  });

  it('stores a Prisma.Decimal in plain notation, never in exponent form', () => {
    const result = jsonInput({
      fee: new Prisma.Decimal('0.000000123456789'),
      big: new Prisma.Decimal('12345678901234567890.5'),
      huge: new Prisma.Decimal('1e+25'),
      negative: new Prisma.Decimal('-0.5'),
      zero: new Prisma.Decimal(0),
    });
    expect(result).toEqual({
      fee: '0.000000123456789',
      big: '12345678901234567890.5',
      huge: '10000000000000000000000000',
      negative: '-0.5',
      zero: '0',
    });
  });

  it('stores a non-finite Decimal as null, like a non-finite number', () => {
    expect(jsonInput({ nan: new Prisma.Decimal(NaN), inf: new Prisma.Decimal(Infinity) })).toEqual({ nan: null, inf: null });
  });

  it('keeps the entries of a Map and a Set instead of collapsing them to {}', () => {
    const result = jsonInput({ map: new Map<unknown, unknown>([['a', 1], [2, { b: 3 }]]), set: new Set([1, 'x']) });
    expect(result).toEqual({ map: { a: 1, '2': { b: 3 } }, set: [1, 'x'] });
  });

  it('keeps name and message of an Error but never its stack', () => {
    const result = jsonInput({ error: new TypeError('boom') }) as { error: Record<string, unknown> };
    expect(result.error).toEqual({ name: 'TypeError', message: 'boom' });
    expect(result.error).not.toHaveProperty('stack');
  });

  it('follows toJSON on any object, once', () => {
    expect(jsonInput({ money: { toJSON: () => ({ amount: '1.50', currency: 'USD' }) } })).toEqual({ money: { amount: '1.50', currency: 'USD' } });
    const selfReturning = { value: 1, toJSON() { return this; } };
    expect(jsonInput(selfReturning)).toEqual({ value: 1 });
  });

  it('allows the same object to appear twice when it is not an ancestor of itself', () => {
    const shared = { n: 1 };
    expect(jsonInput({ a: shared, b: shared, c: [shared, shared] })).toEqual({ a: { n: 1 }, b: { n: 1 }, c: [{ n: 1 }, { n: 1 }] });
  });

  it('refuses a circular structure rather than truncating it', () => {
    const loop: Record<string, unknown> = { name: 'loop' };
    loop.self = loop;
    expect(() => jsonInput(loop)).toThrow(TypeError);
    const array: unknown[] = [];
    array.push(array);
    expect(() => jsonInput(array)).toThrow('circular');
  });

  it('refuses a value nested deeper than the limit and accepts one exactly at it', () => {
    const nest = (levels: number): unknown => {
      let node: unknown = 'leaf';
      for (let i = 0; i < levels; i += 1) node = { next: node };
      return node;
    };
    expect(() => jsonInput(nest(JSON_INPUT_MAX_DEPTH + 2))).toThrow(RangeError);
    expect(() => jsonInput(nest(JSON_INPUT_MAX_DEPTH - 1))).not.toThrow();
  });

  it('drops a __proto__ key so the stored value cannot be reached through the prototype', () => {
    const hostile = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as Record<string, unknown>;
    const result = jsonInput(hostile) as Record<string, unknown>;
    expect(result).toEqual({ safe: 1 });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('turns a top-level null or undefined into {} because the target columns are not nullable', () => {
    expect(jsonInput(null)).toEqual({});
    expect(jsonInput(undefined)).toEqual({});
  });

  it('accepts top-level scalars and arrays', () => {
    expect(jsonInput('text')).toBe('text');
    expect(jsonInput(7)).toBe(7);
    expect(jsonInput(false)).toBe(false);
    expect(jsonInput([{ a: 1 }, undefined])).toEqual([{ a: 1 }, null]);
  });

  it('returns a copy: changing the result never changes the source', () => {
    const source = { nested: { n: 1 }, list: [1] };
    const result = jsonInput(source) as { nested: { n: number }; list: number[] };
    result.nested.n = 99;
    result.list.push(2);
    expect(source).toEqual({ nested: { n: 1 }, list: [1] });
  });
});

describe('jsonObjectInput', () => {
  it('returns a sanitised copy of an object', () => {
    const source = { amount: 5n, when: new Date('2026-01-01T00:00:00.000Z'), skipped: undefined };
    const result = jsonObjectInput(source);
    expect(result).toEqual({ amount: '5', when: '2026-01-01T00:00:00.000Z' });
    expect(result).not.toBe(source);
  });

  it.each([[null], [undefined], [[1, 2]], ['text'], [3], [true]])('turns %p into {}', (value) => {
    expect(jsonObjectInput(value)).toEqual({});
  });
});

describe('jsonObject', () => {
  it('returns a plain object itself, not a copy', () => {
    const column = { a: 1 };
    expect(jsonObject(column)).toBe(column);
  });

  it('accepts an object with a null prototype', () => {
    const column = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
    expect(jsonObject(column)).toBe(column);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an array', [1]],
    ['a string', 'x'],
    ['a number', 1],
    ['a boolean', true],
    ['a Date', new Date()],
    ['a Decimal', new Prisma.Decimal(1)],
    ['a class instance', new (class Holder { value = 1; })()],
  ])('returns {} for %s', (_label, value) => {
    expect(jsonObject(value)).toEqual({});
  });

  it('returns a fresh {} each time, so a caller may write into it', () => {
    const first = jsonObject(null);
    first.leak = true;
    expect(jsonObject(null)).toEqual({});
  });
});
