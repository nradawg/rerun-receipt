/**
 * Checking a second run against a receipt.
 *
 * The tempting shape for this function is a boolean: digests equal, therefore
 * reproduced. That boolean is the reason receipts get trusted when they should
 * not be, because it collapses three genuinely different outcomes into two:
 *
 *   REPRODUCED     the closure matches and so does the number.
 *   DIVERGED       something in the closure moved. The report has to name it,
 *                  because "the runs differ" sends a reader back to a diff of
 *                  two whole configs, which is where they give up.
 *   UNEXPLAINED    the closure matches and the number does not. A boolean
 *                  reports this as reproduced. It is the opposite: it is proof
 *                  that the receipt failed to close over something. Reporting
 *                  it as its own verdict is the point of this module.
 *
 * A fourth case deserves a mention rather than a verdict of its own: the
 * closure moved and the number happened to land in the same place. That is not
 * reproduction, it is a coincidence over different inputs, and it is recorded
 * as a note on a `diverged` result.
 */
import { ReceiptError } from './errors.js';
import type { InputRecord, Receipt, Tier } from './receipt.js';

export type DivergenceKind =
  | 'input-added'
  | 'input-removed'
  | 'input-changed'
  | 'unit-added'
  | 'unit-removed'
  | 'value-changed';

export interface Divergence {
  readonly kind: DivergenceKind;
  /** The input path, the unit id, or the literal string `value`. */
  readonly path: string;
  readonly tier: Tier | null;
  /** What the first receipt recorded, or null when it recorded nothing. */
  readonly expected: string | null;
  /** What the second receipt recorded, or null when it recorded nothing. */
  readonly actual: string | null;
  /** Full sentence explaining why this difference can move the number. */
  readonly why: string;
}

export interface Note {
  readonly path: string;
  readonly message: string;
}

export interface Comparison {
  readonly verdict: 'reproduced' | 'diverged' | 'unexplained';
  readonly metric: string;
  readonly closureMatched: boolean;
  readonly valueMatched: boolean;
  readonly divergences: readonly Divergence[];
  readonly notes: readonly Note[];
  /** The single input a reader should look at first, or null. */
  readonly blame: Divergence | null;
  explain(): string;
}

export interface CompareOptions {
  /**
   * Absolute tolerance on the reported number. The default is 0 because a
   * tolerance picked by this library would be a guess about how much drift the
   * caller considers acceptable, and that guess would silently absorb real
   * regressions.
   */
  readonly tolerance?: number;
}

const TIER_WHY: Record<Tier, string> = {
  declared:
    'The two runs were configured differently at this path, so they did not measure the same thing and the numbers are not comparable.',
  resolved:
    'The same declared configuration resolved to a different value on the two runs. This is the class of input a config digest holds still for, and it moves the number anyway.',
  component:
    'The code that produced the number is not the same in both runs, so even an identical case set can score differently.',
  environment:
    'The recorded environment differed between the runs, and it was recorded precisely because it can move the number.',
};

export function compare(expected: Receipt, actual: Receipt, options: CompareOptions = {}): Comparison {
  const tolerance = options.tolerance ?? 0;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new ReceiptError(
      'BAD_TOLERANCE',
      `A comparison tolerance must be a finite number that is zero or greater, and ${String(tolerance)} is not one. A NaN tolerance in particular would make every comparison fail the value check while reporting nothing useful about why.`,
    );
  }

  if (expected.version !== actual.version) {
    throw new ReceiptError(
      'VERSION_MISMATCH',
      `These receipts were written in format versions ${expected.version} and ${actual.version}. Fields can change meaning between versions, so comparing them would produce a divergence report about the format rather than about the runs. Regenerate the older receipt with the current version.`,
    );
  }

  if (expected.metric !== actual.metric) {
    throw new ReceiptError(
      'METRIC_MISMATCH',
      `These receipts defend different metrics (${JSON.stringify(expected.metric)} and ${JSON.stringify(actual.metric)}), so there is no sense in which the second reproduces the first. Comparing them anyway would report every input as diverged and bury the fact that the wrong pair of files was loaded.`,
    );
  }

  const divergences: Divergence[] = [];
  const notes: Note[] = [];

  compareInputs(expected.inputs, actual.inputs, divergences, notes);
  compareUnits(expected.participation.units, actual.participation.units, divergences);

  const valueMatched = Math.abs(expected.value - actual.value) <= tolerance;
  const closureMatched = expected.closure === actual.closure;

  if (!valueMatched) {
    divergences.push({
      kind: 'value-changed',
      path: 'value',
      tier: null,
      expected: String(expected.value),
      actual: String(actual.value),
      why:
        tolerance === 0
          ? 'The reported numbers are not equal.'
          : `The reported numbers differ by more than the tolerance of ${tolerance}.`,
    });
  }

  if (closureMatched && divergences.some((entry) => entry.kind !== 'value-changed')) {
    // Unreachable for receipts produced by this library, since the closure
    // covers exactly the inputs and units that were compared. If it ever fires,
    // one of the two receipts is internally inconsistent and every conclusion
    // drawn from it would be wrong, so it is louder than a note.
    throw new ReceiptError(
      'CORRUPT_RECEIPT',
      'These two receipts carry the same closure digest but disagree about their recorded inputs, which cannot happen for a receipt this library sealed. At least one of them was edited after sealing, so no comparison of them means anything.',
    );
  }

  if (!closureMatched && valueMatched) {
    notes.push({
      path: 'value',
      message:
        'The two runs reported the same number over different inputs. That is a coincidence, not a reproduction, and the number is not evidence that the change was harmless.',
    });
  }

  const verdict: Comparison['verdict'] = !closureMatched
    ? 'diverged'
    : valueMatched
      ? 'reproduced'
      : 'unexplained';

  const blame = pickBlame(divergences);

  const comparison: Comparison = {
    verdict,
    metric: expected.metric,
    closureMatched,
    valueMatched,
    divergences,
    notes,
    blame,
    explain: () => explain(expected, actual, verdict, divergences, notes, tolerance),
  };
  return comparison;
}

function compareInputs(
  expected: readonly InputRecord[],
  actual: readonly InputRecord[],
  divergences: Divergence[],
  notes: Note[],
): void {
  const left = new Map(expected.map((input) => [input.path, input] as const));
  const right = new Map(actual.map((input) => [input.path, input] as const));
  const paths = [...new Set([...left.keys(), ...right.keys()])].sort();

  for (const path of paths) {
    const before = left.get(path);
    const after = right.get(path);

    if (before === undefined && after !== undefined) {
      divergences.push({
        kind: 'input-added',
        path,
        tier: after.tier,
        expected: null,
        actual: after.display,
        why: `The second run recorded an input the first run never mentioned, so the first receipt could not have closed over it. ${TIER_WHY[after.tier]}`,
      });
      continue;
    }
    if (before !== undefined && after === undefined) {
      divergences.push({
        kind: 'input-removed',
        path,
        tier: before.tier,
        expected: before.display,
        actual: null,
        why: `The second run did not record an input the first run did, so whatever it resolved to this time is outside the receipt. ${TIER_WHY[before.tier]}`,
      });
      continue;
    }
    if (before === undefined || after === undefined) continue;

    if (before.digest !== after.digest) {
      const tier = before.tier === after.tier ? before.tier : after.tier;
      divergences.push({
        kind: 'input-changed',
        path,
        tier,
        expected: before.display,
        actual: after.display,
        why: TIER_WHY[tier],
      });
      continue;
    }

    // Identical value, different story about where it came from. This does not
    // move the number, so it is a note. Reporting it as a divergence would fill
    // clean comparisons with noise, and a report full of noise is a report
    // nobody reads.
    if (before.tier !== after.tier) {
      notes.push({
        path,
        message: `The value is identical but its tier changed from ${before.tier} to ${after.tier}. The number is unaffected; the provenance is not.`,
      });
    } else if (before.origin !== after.origin) {
      notes.push({
        path,
        message: `The value is identical but its origin changed from ${describeOrigin(before.origin)} to ${describeOrigin(after.origin)}. The number is unaffected, though the two runs reached it by different routes.`,
      });
    }
  }
}

function describeOrigin(origin: string | null): string {
  return origin === null ? 'unrecorded' : JSON.stringify(origin);
}

function compareUnits(
  expected: readonly string[],
  actual: readonly string[],
  divergences: Divergence[],
): void {
  const before = new Set(expected);
  const after = new Set(actual);

  for (const unit of expected) {
    if (!after.has(unit)) {
      divergences.push({
        kind: 'unit-removed',
        path: unit,
        tier: null,
        expected: 'reported a verdict',
        actual: null,
        why: 'This unit returned a verdict in the first run and not in the second, so the second number is an aggregate over a smaller set. Nothing in a config digest changes when a case times out.',
      });
    }
  }
  for (const unit of actual) {
    if (!before.has(unit)) {
      divergences.push({
        kind: 'unit-added',
        path: unit,
        tier: null,
        expected: null,
        actual: 'reported a verdict',
        why: 'This unit returned a verdict in the second run and not in the first, so the second number is an aggregate over a larger set.',
      });
    }
  }
}

/**
 * The one line a reader should act on. Inputs come before units because a
 * changed input usually explains the missing units, and a report that leads
 * with 40 timed out cases hides the filter change that caused them.
 */
function pickBlame(divergences: readonly Divergence[]): Divergence | null {
  const order: DivergenceKind[] = [
    'input-changed',
    'input-added',
    'input-removed',
    'unit-removed',
    'unit-added',
    'value-changed',
  ];
  for (const kind of order) {
    const found = divergences.find((entry) => entry.kind === kind);
    if (found !== undefined) return found;
  }
  return null;
}

const UNIT_LINE_LIMIT = 10;

function explain(
  expected: Receipt,
  actual: Receipt,
  verdict: Comparison['verdict'],
  divergences: readonly Divergence[],
  notes: readonly Note[],
  tolerance: number,
): string {
  const lines: string[] = [];
  const numbers = `Expected ${expected.value}, got ${actual.value}${tolerance > 0 ? ` (tolerance ${tolerance})` : ''}.`;

  if (verdict === 'reproduced') {
    lines.push(`rerun-receipt: ${actual.metric} reproduced.`);
    lines.push('');
    lines.push(
      `${expected.inputs.length} recorded inputs and ${expected.participation.count} participating units are identical, and the number matches. ${numbers}`,
    );
    appendNotes(lines, notes);
    return lines.join('\n');
  }

  if (verdict === 'unexplained') {
    lines.push(`rerun-receipt: the closure over ${actual.metric} matched but the number did not.`);
    lines.push('');
    lines.push(numbers);
    lines.push('');
    lines.push(
      `Every one of the ${expected.inputs.length} recorded inputs is identical and the same ${expected.participation.count} units reported verdicts, so nothing in this receipt accounts for the difference.`,
    );
    lines.push(
      'That is not a reproduction. It means the receipt is incomplete: something that moved the number was never recorded. Common culprits are an unrecorded scorer version, a value resolved from the host rather than the config, a shuffle seed, and a cache that was warm on one run and cold on the other. Record it with declare(), resolve(), or component() and run both sides again.',
    );
    appendNotes(lines, notes);
    return lines.join('\n');
  }

  const inputDivergences = divergences.filter((entry) => entry.kind.startsWith('input-'));
  const unitDivergences = divergences.filter((entry) => entry.kind.startsWith('unit-'));

  lines.push(`rerun-receipt: the second run did not reproduce ${actual.metric}.`);
  lines.push('');
  lines.push(numbers);

  if (inputDivergences.length > 0) {
    lines.push('');
    lines.push(`${inputDivergences.length} input${inputDivergences.length === 1 ? '' : 's'} diverged:`);
    for (const entry of inputDivergences) {
      lines.push(`  ${entry.path} (${entry.tier ?? 'unknown tier'}): ${renderChange(entry)}`);
      lines.push(`      ${entry.why}`);
    }
  }

  if (unitDivergences.length > 0) {
    const removed = unitDivergences.filter((entry) => entry.kind === 'unit-removed');
    const added = unitDivergences.filter((entry) => entry.kind === 'unit-added');
    lines.push('');
    lines.push(
      `The participating unit set changed: ${removed.length} unit${removed.length === 1 ? '' : 's'} stopped reporting, ${added.length} started.`,
    );
    for (const entry of unitDivergences.slice(0, UNIT_LINE_LIMIT)) {
      lines.push(`  ${entry.kind === 'unit-removed' ? 'missing from run 2' : 'new in run 2'}: ${entry.path}`);
    }
    if (unitDivergences.length > UNIT_LINE_LIMIT) {
      lines.push(`  and ${unitDivergences.length - UNIT_LINE_LIMIT} more`);
    }
    lines.push(
      `      The number is an aggregate over ${expected.participation.count} units in the first run and ${actual.participation.count} in the second, so the denominators are not the same.`,
    );
  }

  appendNotes(lines, notes);
  return lines.join('\n');
}

function appendNotes(lines: string[], notes: readonly Note[]): void {
  if (notes.length === 0) return;
  lines.push('');
  lines.push(`${notes.length} note${notes.length === 1 ? '' : 's'}:`);
  for (const note of notes) lines.push(`  ${note.path}: ${note.message}`);
}

function renderChange(entry: Divergence): string {
  if (entry.expected === null) return `absent in run 1, ${entry.actual ?? 'absent'} in run 2`;
  if (entry.actual === null) return `${entry.expected} in run 1, absent in run 2`;
  return `expected ${entry.expected}, got ${entry.actual}`;
}
