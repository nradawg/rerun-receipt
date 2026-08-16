import { describe, expect, it } from 'vitest';
import { ReceiptError, canonicalize, display, sha256 } from '../src/index.js';

const digest = (value: unknown): string => sha256(canonicalize(value, 'root'));

describe('what JSON.stringify erases', () => {
  it('keeps Set members, which JSON flattens to an empty object', () => {
    const hard = { tags: new Set(['hard', 'long-context']) };
    const smoke = { tags: new Set(['smoke']) };

    // The naive receipt: byte-identical digests over disjoint case sets.
    expect(JSON.stringify(hard)).toBe(JSON.stringify(smoke));
    expect(JSON.stringify(hard)).toBe('{"tags":{}}');

    expect(digest(hard)).not.toBe(digest(smoke));
  });

  it('treats a Set as order independent', () => {
    expect(digest(new Set(['b', 'a', 'c']))).toBe(digest(new Set(['c', 'b', 'a'])));
  });

  it('distinguishes a Set of the string "1" from a Set of the number 1', () => {
    expect(digest(new Set(['1']))).not.toBe(digest(new Set([1])));
  });

  it('distinguishes an empty Set from an empty array and an empty object', () => {
    expect(digest(new Set())).not.toBe(digest([]));
    expect(digest(new Set())).not.toBe(digest({}));
  });

  it('distinguishes an explicit undefined from an absent key', () => {
    const explicit = { limit: undefined };
    const absent = {};

    expect(JSON.stringify(explicit)).toBe(JSON.stringify(absent));
    expect(digest(explicit)).not.toBe(digest(absent));
  });

  it('distinguishes an explicit undefined from an explicit null', () => {
    expect(digest({ limit: undefined })).not.toBe(digest({ limit: null }));
  });

  it('ignores key insertion order, which JSON preserves', () => {
    const first = { alpha: 1, beta: 2 };
    const second: Record<string, number> = {};
    second['beta'] = 2;
    second['alpha'] = 1;

    expect(JSON.stringify(first)).not.toBe(JSON.stringify(second));
    expect(digest(first)).toBe(digest(second));
  });

  it('ignores key insertion order at every depth', () => {
    const first = { outer: { a: 1, b: { x: 1, y: 2 } } };
    const second = { outer: { b: { y: 2, x: 1 }, a: 1 } };
    expect(digest(first)).toBe(digest(second));
  });

  it('keeps NaN and Infinity distinct, which JSON turns into null', () => {
    expect(JSON.stringify({ score: NaN })).toBe(JSON.stringify({ score: null }));
    expect(digest({ score: NaN })).not.toBe(digest({ score: null }));
    expect(digest({ score: Infinity })).not.toBe(digest({ score: -Infinity }));
    expect(digest({ score: Infinity })).not.toBe(digest({ score: null }));
  });

  it('keeps -0 distinct from 0', () => {
    expect(JSON.stringify(-0)).toBe('0');
    expect(digest(-0)).not.toBe(digest(0));
  });

  it('encodes BigInt, which JSON refuses outright', () => {
    expect(() => JSON.stringify({ n: 1n })).toThrow(TypeError);
    expect(digest(1n)).not.toBe(digest(1));
    expect(digest(1n)).toBe(digest(1n));
  });

  it('keeps a Date distinct from the string it prints as', () => {
    const when = new Date('2026-02-01T00:00:00.000Z');
    expect(JSON.parse(JSON.stringify({ at: when }))).toEqual({ at: when.toISOString() });
    expect(digest(when)).not.toBe(digest(when.toISOString()));
  });

  it('keeps two different regular expressions distinct', () => {
    expect(JSON.stringify(/a/g)).toBe(JSON.stringify(/b/i));
    expect(digest(/a/g)).not.toBe(digest(/b/i));
    expect(digest(/a/g)).not.toBe(digest(/a/i));
  });

  it('keeps a Map distinct from a plain object holding the same entries', () => {
    const asMap = new Map([['a', 1]]);
    expect(JSON.stringify(asMap)).toBe('{}');
    expect(digest(asMap)).not.toBe(digest({ a: 1 }));
  });

  it('treats a Map as order independent over its keys', () => {
    const first = new Map<string, number>([
      ['a', 1],
      ['b', 2],
    ]);
    const second = new Map<string, number>([
      ['b', 2],
      ['a', 1],
    ]);
    expect(digest(first)).toBe(digest(second));
  });

  it('distinguishes an array hole from an explicit undefined and from null', () => {
    const sparse: unknown[] = [1];
    sparse.length = 3;
    sparse[2] = 3;

    expect(JSON.stringify(sparse)).toBe('[1,null,3]');
    expect(digest(sparse)).not.toBe(digest([1, undefined, 3]));
    expect(digest(sparse)).not.toBe(digest([1, null, 3]));
  });
});

describe('length prefixing', () => {
  it('does not let two arrays of strings concatenate to the same bytes', () => {
    expect(digest(['ab', 'c'])).not.toBe(digest(['a', 'bc']));
  });

  it('does not let a key and its value run together', () => {
    expect(digest({ ab: 'c' })).not.toBe(digest({ a: 'bc' }));
  });

  it('separates nested arrays from flat ones', () => {
    expect(digest([['a'], ['b']])).not.toBe(digest([['a', 'b']]));
  });

  it('keeps array order, because array order is meaningful', () => {
    expect(digest(['a', 'b'])).not.toBe(digest(['b', 'a']));
  });
});

describe('values with no faithful encoding are refused', () => {
  it('refuses a function and names the path', () => {
    expect(() => canonicalize({ scorer: () => 1 }, 'config')).toThrow(ReceiptError);
    try {
      canonicalize({ scorer: () => 1 }, 'config');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('UNCANONICAL_VALUE');
      expect((error as ReceiptError).message).toContain('config.scorer');
      expect((error as ReceiptError).message).toContain('captured state');
    }
  });

  it('refuses a symbol value', () => {
    expect(() => canonicalize(Symbol('x'), 'root')).toThrow(/symbols are unique per realm/);
  });

  it('refuses a symbol-keyed property on an object', () => {
    const value = { a: 1, [Symbol('hidden')]: 2 };
    expect(() => canonicalize(value, 'root')).toThrow(/symbol-keyed property/);
  });

  it('refuses a getter rather than calling it', () => {
    let calls = 0;
    const value = {
      get limit() {
        calls += 1;
        return 200;
      },
    };
    expect(() => canonicalize(value, 'config')).toThrow(/is a getter/);
    expect(calls).toBe(0);
  });

  it('refuses a non-enumerable own property', () => {
    const value: Record<string, unknown> = { a: 1 };
    Object.defineProperty(value, 'secret', { value: 2, enumerable: false });
    expect(() => canonicalize(value, 'root')).toThrow(/non-enumerable/);
  });

  it('refuses a class instance', () => {
    class Scorer {
      threshold = 0.5;
    }
    expect(() => canonicalize(new Scorer(), 'config.scorer')).toThrow(/class instance/);
  });

  it('accepts a null-prototype record and treats it like a plain object', () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare['a'] = 1;
    expect(digest(bare)).toBe(digest({ a: 1 }));
  });

  it('refuses an array carrying a non-index property', () => {
    const cases: unknown[] & { tag?: string } = ['a'];
    cases.tag = 'hard';
    expect(JSON.stringify(cases)).toBe('["a"]');
    expect(() => canonicalize(cases, 'cases')).toThrow(/non-index property/);
  });

  it('refuses a cycle', () => {
    const value: Record<string, unknown> = { a: 1 };
    value['self'] = value;
    try {
      canonicalize(value, 'root');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('CYCLE');
    }
  });

  it('accepts the same object referenced twice without calling it a cycle', () => {
    const shared = { a: 1 };
    expect(digest({ left: shared, right: shared })).toBe(digest({ left: { a: 1 }, right: { a: 1 } }));
  });

  it('refuses a structure deeper than the walk limit', () => {
    let value: Record<string, unknown> = {};
    for (let index = 0; index < 200; index += 1) value = { next: value };
    try {
      canonicalize(value, 'root');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('DEPTH_LIMIT');
    }
  });

  it('refuses an Invalid Date', () => {
    expect(() => canonicalize(new Date('not a date'), 'cutoff')).toThrow(/Invalid Date/);
  });

  it('refuses a Map whose distinct keys encode identically', () => {
    const ambiguous = new Map<unknown, string>([
      [{ id: 1 }, 'first'],
      [{ id: 1 }, 'second'],
    ]);
    try {
      canonicalize(ambiguous, 'lookup');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('AMBIGUOUS_MAP_KEY');
      expect((error as ReceiptError).message).toContain('order the Map was built in');
    }
  });

  it('refuses a multi byte typed array because its bytes are host ordered', () => {
    expect(() => canonicalize(new Float64Array([1]), 'weights')).toThrow(/byte order/);
  });

  it('encodes single byte views, treating Buffer and Uint8Array alike', () => {
    expect(digest(new Uint8Array([1, 2, 3]))).toBe(digest(Buffer.from([1, 2, 3])));
    expect(digest(new Uint8Array([1, 2, 3]))).not.toBe(digest(new Uint8Array([1, 2, 4])));
    expect(digest(new Uint8Array([1, 2]))).not.toBe(digest(new Int8Array([1, 2])));
  });
});

describe('stability', () => {
  it('produces the same digest for two separately built identical values', () => {
    const build = (): unknown => ({
      tags: new Set(['hard', 'long-context']),
      limit: undefined,
      thresholds: new Map<string, number>([['exact', 0.5]]),
      cutoff: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(digest(build())).toBe(digest(build()));
  });

  it('renders a readable display for a Set without hashing it', () => {
    expect(display(new Set(['long-context', 'hard']))).toBe('Set(2){"hard", "long-context"}');
    expect(display(undefined)).toBe('undefined');
    expect(display(-0)).toBe('-0');
    expect(display(200)).toBe('200');
  });

  it('truncates a very long display instead of dumping the whole value', () => {
    const rendered = display(Array.from({ length: 200 }, (_unused, index) => index));
    expect(rendered.length).toBeLessThanOrEqual(120);
    expect(rendered.endsWith('...')).toBe(true);
  });
});
