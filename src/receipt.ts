/**
 * Building and sealing a receipt.
 *
 * A digest over the config a caller declared is not a closure over the number
 * the run reported. Three whole classes of input sit outside the declared
 * config and every one of them moves a mean:
 *
 *   RESOLVED VALUES. `concurrency: 'auto'` is one declared string that becomes
 *   8 on CI and 4 on a laptop. The declared digest holds still across that.
 *   `limit: undefined` is one declared absence that becomes 200 under one
 *   default and 5000 under another.
 *
 *   COMPONENTS. The scorer has its own version. Nothing in the config changes
 *   when the scorer's tie-breaking rule changes, and the mean moves anyway.
 *
 *   PARTICIPATION. The number is an aggregate over the cases that actually
 *   returned a verdict. Four cases timing out is not visible in any config,
 *   and it changes the denominator.
 *
 * So the builder records four tiers, and refuses to seal while anything it was
 * told to expect is still missing. `defer` is the mechanism: a caller marks a
 * path as resolving at runtime, and sealing without the resolved value is an
 * error rather than a receipt with a hole in it.
 *
 * One deliberate omission: the reported value is NOT part of the closure
 * digest. Folding it in would make every mismatch look like an input mismatch
 * and would make it impossible to detect the interesting case, which is a
 * closure that matches while the number does not. That case means the receipt
 * is incomplete, and `compare` reports it as such instead of calling it
 * reproduced.
 */
import { canonicalize, display, sha256 } from './canonical.js';
import { ReceiptError } from './errors.js';

export const RECEIPT_VERSION = 1;

export type Tier = 'declared' | 'resolved' | 'component' | 'environment';

export interface InputRecord {
  /** Dotted name the caller chose, for example `filters.tags`. */
  readonly path: string;
  readonly tier: Tier;
  /** The canonical encoding. Identity lives here and nowhere else. */
  readonly canonical: string;
  /** sha256 of `canonical`, so a divergence can be pinpointed cheaply. */
  readonly digest: string;
  /** Where the value came from. Required for resolved inputs, else null. */
  readonly origin: string | null;
  /** Short human rendering, used in divergence reports. */
  readonly display: string;
}

export interface Participation {
  readonly count: number;
  readonly digest: string;
  /** Sorted unit ids, retained so a divergence can name the missing case. */
  readonly units: readonly string[];
}

export interface Receipt {
  readonly version: number;
  readonly metric: string;
  /** The number this receipt exists to defend. Not part of `closure`. */
  readonly value: number;
  /** Sorted by path. */
  readonly inputs: readonly InputRecord[];
  readonly participation: Participation;
  /** Digest over the metric, every input, and the participation set. */
  readonly closure: string;
}

export interface ComponentIdentity {
  readonly name: string;
  readonly version: string;
}

interface Pending {
  readonly path: string;
  readonly reason: string;
}

/** Rejects control characters so a path can be printed in a report verbatim. */
const PATH_PATTERN = /^[^\u0000-\u001f\u007f]+$/;

export class ReceiptBuilder {
  private readonly metric: string;
  private readonly inputs = new Map<string, InputRecord>();
  private readonly pending = new Map<string, Pending>();
  private readonly units = new Set<string>();
  private sealed = false;

  constructor(metric: string) {
    this.metric = requireName(metric, 'metric');
  }

  /** A value the caller wrote down. */
  declare(path: string, value: unknown, origin?: string): this {
    const key = this.claim(path, 'declare');
    this.assertNotDeferred(key, 'declare');
    this.inputs.set(key, this.record(key, 'declared', value, origin ?? null));
    return this;
  }

  /**
   * Mark a path as one whose value is decided at runtime. Sealing before it is
   * resolved throws. This is the whole point of the tier: `concurrency: 'auto'`
   * declared and never resolved is a receipt that agrees with itself across two
   * machines that ran different numbers of workers.
   */
  defer(path: string, reason: string): this {
    this.assertOpen();
    const key = normalizePath(path);
    if (this.inputs.has(key)) {
      throw new ReceiptError(
        'DUPLICATE_INPUT',
        `The path ${JSON.stringify(key)} already has a recorded value, so deferring it now would leave two different accounts of what determined the number. Defer a path before you record anything at it, or drop the defer.`,
      );
    }
    if (this.pending.has(key)) {
      throw new ReceiptError(
        'DUPLICATE_INPUT',
        `The path ${JSON.stringify(key)} was already deferred. Deferring it twice cannot mean anything more than deferring it once, and the duplicate usually means two code paths both think they own this input.`,
      );
    }
    this.pending.set(key, { path: key, reason: requireName(reason, 'reason') });
    return this;
  }

  /**
   * A value the runtime worked out. `origin` is required because "8" with no
   * account of where the 8 came from is the input that config digests already
   * fail to capture, and a receipt that records the number without the reason
   * cannot tell a deliberate 8 from an accident of the host.
   */
  resolve(path: string, value: unknown, origin: string): this {
    const key = this.claim(path, 'resolve');
    this.pending.delete(key);
    this.inputs.set(key, this.record(key, 'resolved', value, requireName(origin, 'origin')));
    return this;
  }

  /**
   * The identity of a piece of code that produced the number. The version is
   * mandatory: an unversioned scorer is exactly the input that changes under a
   * team while every config digest holds still.
   */
  component(path: string, identity: ComponentIdentity): this {
    const key = this.claim(path, 'component');
    this.assertNotDeferred(key, 'component');
    const name = typeof identity.name === 'string' ? identity.name.trim() : '';
    const version = typeof identity.version === 'string' ? identity.version.trim() : '';
    if (name === '' || version === '') {
      throw new ReceiptError(
        'BAD_COMPONENT',
        `The component at ${JSON.stringify(key)} needs both a name and a version. A component recorded without a version is the single most common hole in a reproducibility receipt: the config is identical, the scorer changed underneath it, and the receipt says the run reproduced. Pass the package version, a git sha, or a content hash.`,
      );
    }
    const record: InputRecord = {
      path: key,
      tier: 'component',
      canonical: canonicalize({ name, version }, key),
      digest: '',
      origin: null,
      display: `${name}@${version}`,
    };
    this.inputs.set(key, { ...record, digest: sha256(record.canonical) });
    return this;
  }

  /** Something about the host that the caller believes can move the number. */
  environment(path: string, value: unknown): this {
    const key = this.claim(path, 'environment');
    this.assertNotDeferred(key, 'environment');
    this.inputs.set(key, this.record(key, 'environment', value, null));
    return this;
  }

  /**
   * Record that a unit (a case, a row, a sample) actually returned a verdict.
   * The set of units that reported is part of the closure because it is the
   * denominator of any mean, and nothing in a config describes it.
   */
  observe(unitId: string): this {
    this.assertOpen();
    if (typeof unitId !== 'string' || unitId.trim() === '' || unitId.trim() !== unitId) {
      throw new ReceiptError(
        'BAD_UNIT',
        `A unit id must be a non-empty string with no surrounding whitespace, and ${JSON.stringify(unitId)} is not one. Unit ids are compared literally between runs, so " case-1" and "case-1" would be reported as one case appearing and another disappearing.`,
      );
    }
    if (this.units.has(unitId)) {
      throw new ReceiptError(
        'DUPLICATE_UNIT',
        `The unit ${JSON.stringify(unitId)} already reported a verdict. Counting it twice changes the denominator of the reported number while leaving the case list looking complete, which is the failure this receipt exists to catch. Deduplicate upstream, or give the retry its own id.`,
      );
    }
    this.units.add(unitId);
    return this;
  }

  /** How many units have reported so far. */
  get observed(): number {
    return this.units.size;
  }

  /** Paths that were deferred and have not been resolved yet. */
  get unresolved(): readonly string[] {
    return [...this.pending.keys()].sort();
  }

  seal(value: number): Receipt {
    this.assertOpen();

    if (this.pending.size > 0) {
      const listed = [...this.pending.values()]
        .sort((left, right) => (left.path < right.path ? -1 : 1))
        .map((entry) => `${entry.path} (deferred because: ${entry.reason})`)
        .join(', ');
      throw new ReceiptError(
        'UNRESOLVED_DEFERRAL',
        `Cannot seal the receipt for ${JSON.stringify(this.metric)} while these inputs are still unresolved: ${listed}. Each one was declared as resolving at runtime, and a receipt sealed without the resolved value would compare equal across two runs that used different values. Call resolve() with what the run actually used.`,
      );
    }

    if (this.inputs.size === 0) {
      throw new ReceiptError(
        'EMPTY_RECEIPT',
        `Cannot seal a receipt for ${JSON.stringify(this.metric)} with no inputs. A receipt over nothing matches every other receipt over nothing, so it would report every run as reproduced. Record at least the config and the scorer identity.`,
      );
    }

    if (this.units.size === 0) {
      throw new ReceiptError(
        'EMPTY_RECEIPT',
        `Cannot seal a receipt for ${JSON.stringify(this.metric)} with no observed units. The reported number is an aggregate, and without the set of units that returned verdicts the receipt cannot tell a run over 5000 cases from a run over 5. Call observe() for each unit that reported.`,
      );
    }

    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ReceiptError(
        'BAD_VALUE',
        `The reported value for ${JSON.stringify(this.metric)} is ${String(value)}, which is not a finite number. A non-finite aggregate almost always means an empty bucket or a division that went wrong upstream, and sealing it would put a receipt behind a number nobody should be reading.`,
      );
    }

    this.sealed = true;

    const inputs = [...this.inputs.values()].sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );
    const units = [...this.units].sort();
    const participation: Participation = {
      count: units.length,
      digest: digestUnits(units),
      units: Object.freeze(units),
    };

    return freezeReceipt({
      version: RECEIPT_VERSION,
      metric: this.metric,
      value,
      inputs,
      participation,
      closure: computeClosure(this.metric, inputs, participation),
    });
  }

  private assertOpen(): void {
    if (this.sealed) {
      throw new ReceiptError(
        'SEALED',
        `This receipt has already been sealed, and a sealed receipt cannot take new inputs without invalidating the digest that was handed out. Open a new receipt for the next run.`,
      );
    }
  }

  private claim(path: string, operation: string): string {
    this.assertOpen();
    const key = normalizePath(path);
    const existing = this.inputs.get(key);
    if (existing !== undefined) {
      throw new ReceiptError(
        'DUPLICATE_INPUT',
        `The path ${JSON.stringify(key)} was already recorded as ${existing.tier} with value ${existing.display}, so ${operation}() at the same path would leave two answers to the question of what determined the number. Pick the one that the run actually used, or record the second one under its own path.`,
      );
    }
    return key;
  }

  /**
   * A deferred path promised a runtime-resolved value. Filling it in through
   * any other door would leave the receipt claiming a declared constant where
   * the run actually used whatever the host handed it, which is the exact
   * substitution this tier exists to prevent.
   */
  private assertNotDeferred(path: string, operation: string): void {
    const pending = this.pending.get(path);
    if (pending !== undefined) {
      throw new ReceiptError(
        'DUPLICATE_INPUT',
        `The path ${JSON.stringify(path)} was deferred because: ${pending.reason}. Calling ${operation}() on it would record a value that the run did not necessarily resolve to. Use resolve() with the value the run actually used, and say where it came from.`,
      );
    }
  }

  private record(path: string, tier: Tier, value: unknown, origin: string | null): InputRecord {
    const canonical = canonicalize(value, path);
    return { path, tier, canonical, digest: sha256(canonical), origin, display: display(value) };
  }
}

export function openReceipt(metric: string): ReceiptBuilder {
  return new ReceiptBuilder(metric);
}

function normalizePath(path: string): string {
  if (typeof path !== 'string' || path.trim() === '' || path.trim() !== path || !PATH_PATTERN.test(path)) {
    throw new ReceiptError(
      'BAD_PATH',
      `An input path must be a non-empty string with no surrounding whitespace and no control characters, and ${JSON.stringify(path)} is not one. Paths are compared literally between two receipts and printed verbatim in divergence reports, so a padded or multi-line path would show up as two unrelated inputs.`,
    );
  }
  return path;
}

function requireName(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ReceiptError(
      label === 'metric' ? 'BAD_PATH' : 'BAD_ORIGIN',
      `The ${label} must be a non-empty string, and ${JSON.stringify(value)} is not one. This string is what a reader sees when the two runs disagree, so an empty one turns a precise report into a shrug.`,
    );
  }
  return value;
}

/**
 * Length-prefixed framing, for the same reason the value encoder uses it: two
 * different input lists must not be able to concatenate to the same bytes.
 */
function frame(text: string): string {
  return `${text.length}:${text}|`;
}

function digestUnits(sortedUnits: readonly string[]): string {
  return sha256(sortedUnits.map(frame).join(''));
}

function computeClosure(
  metric: string,
  inputs: readonly InputRecord[],
  participation: Participation,
): string {
  const parts: string[] = [`rerun-receipt/v${RECEIPT_VERSION}|`, frame(metric)];
  for (const input of inputs) {
    // `tier` and `origin` are deliberately excluded. A concurrency of 8 that
    // the host resolved and a concurrency of 8 someone typed into the config
    // produce the same number, so a provenance difference is reported as a
    // note rather than as a divergence, and a report full of divergences that
    // cannot have moved the number is a report nobody reads. This also keeps
    // the invariant that a closure mismatch always has at least one named
    // cause in the divergence list.
    parts.push(frame(input.path), frame(input.canonical));
  }
  parts.push(frame(`units:${participation.count}`), frame(participation.digest));
  return sha256(parts.join(''));
}

function freezeReceipt(receipt: Receipt): Receipt {
  for (const input of receipt.inputs) Object.freeze(input);
  Object.freeze(receipt.inputs);
  Object.freeze(receipt.participation.units);
  Object.freeze(receipt.participation);
  return Object.freeze(receipt);
}

/**
 * The closure deliberately excludes the reported value, which leaves the value
 * field of a serialized receipt unprotected on its own. This binds the two
 * together for transport, so an artifact whose number was edited after the run
 * is refused at parse time without giving the closure a second meaning.
 */
function computeIntegrity(closure: string, value: number): string {
  return sha256(`${frame(closure)}${frame(String(value))}`);
}

/** JSON text suitable for a CI artifact. */
export function serializeReceipt(receipt: Receipt): string {
  return JSON.stringify({
    version: receipt.version,
    metric: receipt.metric,
    value: receipt.value,
    closure: receipt.closure,
    integrity: computeIntegrity(receipt.closure, receipt.value),
    inputs: receipt.inputs.map((input) => ({
      path: input.path,
      tier: input.tier,
      canonical: input.canonical,
      digest: input.digest,
      origin: input.origin,
      display: input.display,
    })),
    participation: {
      count: receipt.participation.count,
      digest: receipt.participation.digest,
      units: receipt.participation.units,
    },
  });
}

const TIERS = new Set<string>(['declared', 'resolved', 'component', 'environment']);

/**
 * Read a receipt back and recompute everything derivable from its contents.
 * A receipt that arrives truncated, reordered, or hand-edited is refused here
 * rather than three steps later inside a comparison that would then blame the
 * wrong input.
 */
export function parseReceipt(text: string): Receipt {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (cause) {
    throw new ReceiptError(
      'CORRUPT_RECEIPT',
      `The receipt is not valid JSON (${(cause as Error).message}). A truncated artifact is the usual cause, and a partially read receipt would compare as a different run rather than as a broken file.`,
    );
  }

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ReceiptError('CORRUPT_RECEIPT', 'The receipt must be a JSON object, and this one is not.');
  }
  const body = raw as Record<string, unknown>;

  if (body['version'] !== RECEIPT_VERSION) {
    throw new ReceiptError(
      'VERSION_MISMATCH',
      `This receipt says it is format version ${String(body['version'])} and this build reads version ${RECEIPT_VERSION}. Reading it anyway would mean guessing at fields that may have changed meaning, so compare it with the version of this library that wrote it.`,
    );
  }

  const metric = body['metric'];
  const value = body['value'];
  const closure = body['closure'];
  if (typeof metric !== 'string' || metric === '') {
    throw new ReceiptError('CORRUPT_RECEIPT', 'The receipt is missing its metric name, so there is no way to tell what number it defends.');
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ReceiptError('CORRUPT_RECEIPT', `The receipt reports ${String(value)} as its value, which is not a finite number and cannot have been produced by seal().`);
  }
  if (typeof closure !== 'string' || closure === '') {
    throw new ReceiptError('CORRUPT_RECEIPT', 'The receipt has no closure digest, so nothing about it can be verified.');
  }

  const inputs = parseInputs(body['inputs']);
  const participation = parseParticipation(body['participation']);

  const recomputed = computeClosure(metric, inputs, participation);
  if (recomputed !== closure) {
    throw new ReceiptError(
      'CORRUPT_RECEIPT',
      `The receipt for ${JSON.stringify(metric)} carries closure ${closure.slice(0, 12)} but its contents hash to ${recomputed.slice(0, 12)}. Something edited or truncated the file after it was sealed. Refusing it here is deliberate: a receipt whose digest does not match its own contents would otherwise be read as evidence about a run that never happened.`,
    );
  }

  const integrity = body['integrity'];
  if (typeof integrity !== 'string' || integrity !== computeIntegrity(closure, value)) {
    throw new ReceiptError(
      'CORRUPT_RECEIPT',
      `The receipt for ${JSON.stringify(metric)} reports ${value}, but that number is not the one this receipt was sealed over. The closure digest covers the inputs and the participating units rather than the number itself, so the two are bound together separately for transport, and that binding does not hold here. Regenerate the receipt from the run.`,
    );
  }

  return freezeReceipt({ version: RECEIPT_VERSION, metric, value, inputs, participation, closure });
}

function parseInputs(raw: unknown): readonly InputRecord[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ReceiptError('CORRUPT_RECEIPT', 'The receipt has no inputs. seal() refuses to produce that, so the file has been altered.');
  }

  const inputs: InputRecord[] = [];
  const seen = new Set<string>();
  let previousPath = '';

  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) {
      throw new ReceiptError('CORRUPT_RECEIPT', 'One of the receipt inputs is not an object.');
    }
    const record = entry as Record<string, unknown>;
    const path = record['path'];
    const tier = record['tier'];
    const canonical = record['canonical'];
    const digest = record['digest'];
    const origin = record['origin'];
    const shown = record['display'];

    if (typeof path !== 'string' || path === '' || typeof canonical !== 'string' || typeof digest !== 'string' || typeof shown !== 'string') {
      throw new ReceiptError('CORRUPT_RECEIPT', `An input record in the receipt is missing a required string field: ${JSON.stringify(record)}.`);
    }
    if (typeof tier !== 'string' || !TIERS.has(tier)) {
      throw new ReceiptError('CORRUPT_RECEIPT', `The input ${JSON.stringify(path)} claims tier ${JSON.stringify(tier)}, which this build does not know how to interpret.`);
    }
    if (origin !== null && typeof origin !== 'string') {
      throw new ReceiptError('CORRUPT_RECEIPT', `The input ${JSON.stringify(path)} has an origin that is neither a string nor null.`);
    }
    if (seen.has(path)) {
      throw new ReceiptError('CORRUPT_RECEIPT', `The receipt records the input ${JSON.stringify(path)} twice, so it has two answers for one input.`);
    }
    if (path < previousPath) {
      throw new ReceiptError(
        'CORRUPT_RECEIPT',
        `The receipt inputs are not in sorted order (${JSON.stringify(path)} follows ${JSON.stringify(previousPath)}). Order is part of what the closure digest covers, so an out of order file is an edited file.`,
      );
    }
    if (sha256(canonical) !== digest) {
      throw new ReceiptError(
        'CORRUPT_RECEIPT',
        `The input ${JSON.stringify(path)} carries a digest that does not match its own canonical encoding, so its recorded value has been changed since the receipt was sealed.`,
      );
    }

    seen.add(path);
    previousPath = path;
    inputs.push({ path, tier: tier as Tier, canonical, digest, origin, display: shown });
  }

  return inputs;
}

function parseParticipation(raw: unknown): Participation {
  if (typeof raw !== 'object' || raw === null) {
    throw new ReceiptError('CORRUPT_RECEIPT', 'The receipt has no participation record, so its denominator is unknown.');
  }
  const body = raw as Record<string, unknown>;
  const count = body['count'];
  const digest = body['digest'];
  const units = body['units'];

  if (!Array.isArray(units) || units.length === 0) {
    throw new ReceiptError('CORRUPT_RECEIPT', 'The receipt lists no participating units, which seal() refuses to produce.');
  }
  const list: string[] = [];
  let previous = '';
  for (const unit of units) {
    if (typeof unit !== 'string' || unit === '') {
      throw new ReceiptError('CORRUPT_RECEIPT', 'A participating unit id in the receipt is not a non-empty string.');
    }
    if (unit < previous) {
      throw new ReceiptError('CORRUPT_RECEIPT', `The participating units are not sorted (${JSON.stringify(unit)} follows ${JSON.stringify(previous)}), so the file has been edited.`);
    }
    if (unit === previous) {
      throw new ReceiptError('CORRUPT_RECEIPT', `The unit ${JSON.stringify(unit)} appears twice in the participation list, which would double count it in the denominator.`);
    }
    previous = unit;
    list.push(unit);
  }
  if (count !== list.length) {
    throw new ReceiptError('CORRUPT_RECEIPT', `The receipt claims ${String(count)} participating units but lists ${list.length}.`);
  }
  if (typeof digest !== 'string' || digest !== digestUnits(list)) {
    throw new ReceiptError('CORRUPT_RECEIPT', 'The participation digest does not match the listed units, so the case list has been changed since the receipt was sealed.');
  }
  return { count: list.length, digest, units: list };
}
