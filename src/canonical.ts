/**
 * Canonical encoding for values that determined a number.
 *
 * The obvious way to fingerprint a config is `sha256(JSON.stringify(config))`,
 * and JSON.stringify erases precisely the parts of a config that are most
 * able to move a score:
 *
 *   JSON.stringify({ tags: new Set(['hard']) })  ===  '{"tags":{}}'
 *   JSON.stringify({ tags: new Set(['smoke']) }) ===  '{"tags":{}}'
 *
 * Two runs over disjoint case sets, byte-identical digests. The same erasure
 * hits an explicit `undefined` (the key vanishes, so "limit was explicitly
 * unset" and "limit was never mentioned" agree while one resolved to 200
 * cases and the other to 5000), NaN and Infinity (both become null), -0,
 * BigInt (throws), Date (indistinguishable from the string it prints as),
 * and RegExp (an empty object). In the other direction JSON.stringify
 * preserves something it should not: key insertion order, so two runs with
 * semantically identical configs disagree, which teaches teams that receipt
 * mismatches are noise.
 *
 * So the encoder below is type-tagged, length-prefixed, and order-normalized:
 *
 *   TAGGED       every kind carries its own prefix, so a Date never collides
 *                with its ISO string and a Map never collides with an object.
 *   LENGTH-PREFIXED  every string is written as `s:<len>:<chars>`, so the
 *                array ['ab','c'] cannot encode to the same bytes as
 *                ['a','bc'].
 *   ORDER-NORMALIZED  object keys and Set members are sorted by their own
 *                encoding, so insertion order is invisible, while arrays keep
 *                their order because array order is meaningful.
 *
 * Anything the encoder cannot represent faithfully is refused rather than
 * approximated, because an approximate fingerprint is a fingerprint that
 * holds still while the number moves.
 */
import { createHash } from 'node:crypto';
import { ReceiptError } from './errors.js';

/**
 * Deep enough for any realistic eval config and shallow enough that a
 * pathological value fails with a readable error instead of a stack overflow
 * thrown from inside the encoder.
 */
const MAX_DEPTH = 64;

/**
 * Only the single-byte views are encoded. A Float64Array is stored in the
 * platform's byte order, so hashing its bytes would make a receipt written on
 * one machine disagree with a receipt written on another for reasons that have
 * nothing to do with the run. Refusing is the honest answer.
 */
const SINGLE_BYTE_VIEWS = new Set(['Uint8Array', 'Int8Array', 'Uint8ClampedArray']);

const MULTI_BYTE_VIEWS = new Set([
  'Uint16Array',
  'Int16Array',
  'Uint32Array',
  'Int32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
]);

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Encode a value to its canonical form, or throw explaining why it has none.
 * `path` is used only to make the error message point at the offending spot.
 */
export function canonicalize(value: unknown, path: string): string {
  return encode(value, path, new Set<object>(), 0);
}

function encode(value: unknown, path: string, stack: Set<object>, depth: number): string {
  if (depth > MAX_DEPTH) {
    throw new ReceiptError(
      'DEPTH_LIMIT',
      `The value at ${path} nests more than ${MAX_DEPTH} levels deep, which this encoder will not walk because a runaway structure would overflow the stack inside the hash instead of producing a readable failure. Flatten the value, or record a summary of it (a count, a digest you computed yourself) as the input instead of the whole structure.`,
    );
  }

  if (value === null) return 'z';
  if (value === undefined) return 'u';

  switch (typeof value) {
    case 'boolean':
      return value ? 'b:1' : 'b:0';
    case 'number':
      return encodeNumber(value);
    case 'bigint':
      return `i:${value.toString()}`;
    case 'string':
      return encodeString(value);
    case 'function':
      throw new ReceiptError(
        'UNCANONICAL_VALUE',
        `The value at ${path} is a function, and a function has no stable content to fingerprint: two runs can pass closures over completely different captured state and still look identical. Record the decision the function encodes (its name, its version, the threshold it applies) as the input instead.`,
      );
    case 'symbol':
      throw new ReceiptError(
        'UNCANONICAL_VALUE',
        `The value at ${path} is a symbol, and symbols are unique per realm, so a receipt containing one could never be reproduced by a second process. Use the string description as the input value instead.`,
      );
  }

  const object = value as object;

  if (stack.has(object)) {
    throw new ReceiptError(
      'CYCLE',
      `The value at ${path} contains a reference back to itself, so it has no finite encoding. Record the parts of it that determined the number rather than the whole graph.`,
    );
  }

  if (object instanceof Date) return encodeDate(object, path);
  if (object instanceof RegExp) return `R:${encodeString(object.source)}${encodeString(object.flags)}`;

  const tag = Object.prototype.toString.call(object).slice(8, -1);
  if (SINGLE_BYTE_VIEWS.has(tag)) return encodeBytes(object as Uint8Array, tag);
  if (MULTI_BYTE_VIEWS.has(tag)) {
    throw new ReceiptError(
      'UNCANONICAL_VALUE',
      `The value at ${path} is a ${tag}, whose bytes are laid out in the running machine's byte order. Hashing them would make a receipt written on one machine disagree with a receipt written on another for a reason that has nothing to do with the run. Convert it to a plain array of numbers first, or record a digest you computed yourself.`,
    );
  }

  stack.add(object);
  try {
    if (Array.isArray(object)) return encodeArray(object, path, stack, depth);
    if (object instanceof Set) return encodeSet(object, path, stack, depth);
    if (object instanceof Map) return encodeMap(object, path, stack, depth);
    return encodePlainObject(object, path, stack, depth);
  } finally {
    // Removed on the way out so that a value referenced twice in different
    // branches encodes fine. Only a genuine cycle should be refused.
    stack.delete(object);
  }
}

function encodeNumber(value: number): string {
  // JSON turns all three of these into `null`, which is how a run whose score
  // came back NaN can carry the same digest as a run whose score was absent.
  if (Number.isNaN(value)) return 'd:nan';
  if (value === Infinity) return 'd:+inf';
  if (value === -Infinity) return 'd:-inf';
  // JSON.stringify(-0) is "0". Kept distinct here because the encoder's job is
  // to preserve distinctions, not to decide which ones the caller cares about.
  if (Object.is(value, -0)) return 'd:-0';
  return `d:${String(value)}`;
}

function encodeString(value: string): string {
  return `s:${value.length}:${value}`;
}

function encodeDate(value: Date, path: string): string {
  const time = value.getTime();
  if (Number.isNaN(time)) {
    throw new ReceiptError(
      'UNCANONICAL_VALUE',
      `The value at ${path} is an Invalid Date, which usually means a date string failed to parse upstream and the failure was never noticed. Fix the parse or record the raw string, because an Invalid Date compares equal to every other Invalid Date and would hide the difference between two runs that read different dates.`,
    );
  }
  return `D:${time}`;
}

function encodeBytes(view: Uint8Array, tag: string): string {
  let hex = '';
  for (const byte of view) hex += byte.toString(16).padStart(2, '0');
  return `X:${encodeString(tag)}${hex.length / 2}:${hex}`;
}

function encodeArray(value: unknown[], path: string, stack: Set<object>, depth: number): string {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') {
      throw new ReceiptError(
        'UNCANONICAL_VALUE',
        `The array at ${path} carries a symbol-keyed property, which JSON drops silently and which this encoder will not drop silently. Move the data onto a plain string key, or leave it out of the receipt on purpose.`,
      );
    }
    if (key === 'length') continue;
    if (!/^(?:0|[1-9][0-9]*)$/.test(key)) {
      throw new ReceiptError(
        'UNCANONICAL_VALUE',
        `The array at ${path} carries a non-index property ${JSON.stringify(key)}. JSON.stringify throws that property away, so a receipt built the obvious way would treat a tagged array and an untagged one as the same input. Put the extra field on an enclosing object instead.`,
      );
    }
  }

  const parts: string[] = [`a:${value.length}:`];
  for (let index = 0; index < value.length; index += 1) {
    // A hole is not the same as an explicit undefined: JSON renders both as
    // null, which is how a truncated list of case ids can pass for a complete
    // one. Holes get their own token.
    if (!(index in value)) {
      parts.push('h');
      continue;
    }
    parts.push(encode(value[index], `${path}[${index}]`, stack, depth + 1));
  }
  return parts.join('');
}

function encodeSet(value: Set<unknown>, path: string, stack: Set<object>, depth: number): string {
  const members: string[] = [];
  let index = 0;
  for (const member of value) {
    members.push(encode(member, `${path}{set ${index}}`, stack, depth + 1));
    index += 1;
  }
  // Sorted by encoding, so a filter set built by pushing tags in a different
  // order is the same input. Two members that encode identically are allowed:
  // the count is part of the encoding, so nothing collapses.
  members.sort();
  return `S:${members.length}:${members.join('')}`;
}

function encodeMap(value: Map<unknown, unknown>, path: string, stack: Set<object>, depth: number): string {
  const entries: Array<{ key: string; value: string }> = [];
  let index = 0;
  for (const [entryKey, entryValue] of value) {
    entries.push({
      key: encode(entryKey, `${path}{map key ${index}}`, stack, depth + 1),
      value: encode(entryValue, `${path}{map value ${index}}`, stack, depth + 1),
    });
    index += 1;
  }
  entries.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));

  for (let position = 1; position < entries.length; position += 1) {
    const previous = entries[position - 1];
    const current = entries[position];
    if (previous !== undefined && current !== undefined && previous.key === current.key) {
      // Array sort is stable, so ties would be broken by insertion order and
      // the digest would silently depend on the order the Map was built in.
      // That is the exact defect this encoder exists to remove, so it is an
      // error rather than a coin flip.
      throw new ReceiptError(
        'AMBIGUOUS_MAP_KEY',
        `The Map at ${path} has two distinct keys that encode identically, so there is no order-independent way to write its entries and the digest would end up depending on the order the Map was built in. Use keys that differ in their content, or convert the Map to a sorted array of pairs yourself.`,
      );
    }
  }

  return `M:${entries.length}:${entries.map((entry) => entry.key + entry.value).join('')}`;
}

function encodePlainObject(value: object, path: string, stack: Set<object>, depth: number): string {
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new ReceiptError(
      'UNCANONICAL_VALUE',
      `The value at ${path} is a class instance rather than a plain object. Its private fields and its prototype are invisible to any structural encoder, so two instances of different classes holding the same public fields would fingerprint identically. Convert it to a plain object containing the fields that actually determined the number.`,
    );
  }

  const keys: string[] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') {
      throw new ReceiptError(
        'UNCANONICAL_VALUE',
        `The object at ${path} has a symbol-keyed property, which JSON drops and which this encoder refuses to drop on your behalf. Move the value onto a string key if it belongs in the receipt.`,
      );
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) continue;
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      throw new ReceiptError(
        'UNCANONICAL_VALUE',
        `The property ${JSON.stringify(key)} at ${path} is a getter. Reading it could return a different answer on the second run or have a side effect, so the encoder will not call it. Read the value yourself and pass the result.`,
      );
    }
    if (!descriptor.enumerable) {
      throw new ReceiptError(
        'UNCANONICAL_VALUE',
        `The property ${JSON.stringify(key)} at ${path} is non-enumerable, so JSON would omit it while it may still have determined the number. Make it enumerable if it belongs in the receipt, or strip it before recording the input.`,
      );
    }
    keys.push(key);
  }

  // Sorted, because insertion order is not part of what a config means, and a
  // receipt that changes when someone reorders two lines in a settings file is
  // a receipt everyone learns to ignore.
  keys.sort();

  const parts: string[] = [`o:${keys.length}:`];
  for (const key of keys) {
    parts.push(encodeString(key));
    parts.push(encode((value as Record<string, unknown>)[key], `${path}.${key}`, stack, depth + 1));
  }
  return parts.join('');
}

const DISPLAY_LIMIT = 120;

/**
 * A short human rendering, stored on the input record so that a divergence
 * report can name what changed without holding on to the original object.
 * This is never hashed: only `canonicalize` decides identity.
 */
export function display(value: unknown): string {
  const rendered = render(value, 0);
  return rendered.length > DISPLAY_LIMIT ? `${rendered.slice(0, DISPLAY_LIMIT - 3)}...` : rendered;
}

function render(value: unknown, depth: number): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';

  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
      return Object.is(value, -0) ? '-0' : String(value);
    case 'bigint':
      return `${value.toString()}n`;
    case 'boolean':
      return String(value);
  }

  if (value instanceof Date) return `Date(${value.toISOString()})`;
  if (value instanceof RegExp) return `RegExp(${value.source}/${value.flags})`;
  if (ArrayBuffer.isView(value)) return `bytes(${(value as Uint8Array).length})`;

  if (depth >= 2) return Array.isArray(value) ? '[...]' : '{...}';

  if (Array.isArray(value)) {
    return `[${value.map((item) => render(item, depth + 1)).join(', ')}]`;
  }
  if (value instanceof Set) {
    const members = [...value].map((item) => render(item, depth + 1)).sort();
    return `Set(${members.length}){${members.join(', ')}}`;
  }
  if (value instanceof Map) {
    const entries = [...value]
      .map(([key, entryValue]) => `${render(key, depth + 1)} => ${render(entryValue, depth + 1)}`)
      .sort();
    return `Map(${entries.length}){${entries.join(', ')}}`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${key}: ${render(record[key], depth + 1)}`).join(', ')}}`;
}
