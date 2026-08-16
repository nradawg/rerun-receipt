import { describe, expect, it } from 'vitest';
import { ReceiptError, compare, openReceipt } from '../src/index.js';
import type { Receipt } from '../src/index.js';

interface RunSpec {
  tags?: Set<string>;
  limit?: unknown;
  limitDeclared?: boolean;
  concurrency?: number;
  scorerVersion?: string;
  units?: string[];
  value?: number;
}

function run(spec: RunSpec = {}): Receipt {
  const builder = openReceipt('accuracy.mean');
  builder.declare('filters.tags', spec.tags ?? new Set(['hard', 'long-context']));
  if (spec.limitDeclared !== false) builder.declare('limit.declared', spec.limit);
  builder.defer('concurrency', 'the config says auto');
  builder.component('scorer', { name: 'exact-match', version: spec.scorerVersion ?? '2.1.0' });
  builder.resolve('concurrency', spec.concurrency ?? 8, 'auto resolved from cpu count');
  for (const unit of spec.units ?? ['case-1', 'case-2', 'case-3']) builder.observe(unit);
  return builder.seal(spec.value ?? 0.8134);
}

describe('reproduction', () => {
  it('reports a matching run as reproduced with no divergences', () => {
    const result = compare(run(), run());
    expect(result.verdict).toBe('reproduced');
    expect(result.divergences).toEqual([]);
    expect(result.blame).toBeNull();
    expect(result.closureMatched).toBe(true);
    expect(result.explain()).toContain('reproduced');
  });

  it('is unmoved by config key order, which a JSON receipt would flag', () => {
    const first = openReceipt('m').declare('config', { alpha: 1, beta: 2 }).observe('u').seal(1);
    const reordered: Record<string, number> = {};
    reordered['beta'] = 2;
    reordered['alpha'] = 1;
    const second = openReceipt('m').declare('config', reordered).observe('u').seal(1);
    expect(compare(first, second).verdict).toBe('reproduced');
  });

  it('accepts a tiny drift when a tolerance is given and rejects it when one is not', () => {
    const first = run({ value: 0.8134 });
    const second = run({ value: 0.8134 + 1e-15 });
    expect(compare(first, second).verdict).toBe('unexplained');
    expect(compare(first, second, { tolerance: 1e-12 }).verdict).toBe('reproduced');
  });
});

describe('the number moved and the receipt says why', () => {
  it('names the filter set when two runs covered disjoint cases', () => {
    const hard = run({ tags: new Set(['hard', 'long-context']), value: 0.81 });
    const smoke = run({ tags: new Set(['smoke']), value: 0.94 });

    const result = compare(hard, smoke);
    expect(result.verdict).toBe('diverged');
    expect(result.blame?.path).toBe('filters.tags');
    expect(result.blame?.kind).toBe('input-changed');
    expect(result.blame?.tier).toBe('declared');
    expect(result.blame?.expected).toBe('Set(2){"hard", "long-context"}');
    expect(result.blame?.actual).toBe('Set(1){"smoke"}');
    expect(result.explain()).toContain('filters.tags');
  });

  it('names the limit when one run left it undefined and the other set it', () => {
    const unset = run({ limit: undefined });
    const set = run({ limit: 5000 });
    const result = compare(unset, set);
    expect(result.blame?.path).toBe('limit.declared');
    expect(result.blame?.expected).toBe('undefined');
    expect(result.blame?.actual).toBe('5000');
  });

  it('names a resolved value that differed while the declared config did not', () => {
    const ci = run({ concurrency: 8 });
    const laptop = run({ concurrency: 4 });
    const result = compare(ci, laptop);
    expect(result.verdict).toBe('diverged');
    expect(result.blame?.path).toBe('concurrency');
    expect(result.blame?.tier).toBe('resolved');
    expect(result.blame?.why).toContain('holds still for');
  });

  it('names the scorer when only its version changed', () => {
    const before = run({ scorerVersion: '2.1.0' });
    const after = run({ scorerVersion: '2.2.0' });
    const result = compare(before, after);
    expect(result.blame?.path).toBe('scorer');
    expect(result.blame?.tier).toBe('component');
    expect(result.blame?.expected).toBe('exact-match@2.1.0');
    expect(result.blame?.actual).toBe('exact-match@2.2.0');
  });

  it('names the case that stopped returning a verdict', () => {
    const full = run({ units: ['case-1', 'case-2', 'case-3'] });
    const short = run({ units: ['case-1', 'case-3'] });
    const result = compare(full, short);
    expect(result.verdict).toBe('diverged');
    expect(result.divergences).toHaveLength(1);
    expect(result.divergences[0]?.kind).toBe('unit-removed');
    expect(result.divergences[0]?.path).toBe('case-2');
    expect(result.explain()).toContain('missing from run 2: case-2');
  });

  it('reports a unit that appeared only in the second run', () => {
    const short = run({ units: ['case-1'] });
    const full = run({ units: ['case-1', 'case-9'] });
    const result = compare(short, full);
    expect(result.divergences[0]?.kind).toBe('unit-added');
    expect(result.divergences[0]?.path).toBe('case-9');
  });

  it('reports an input the second run recorded and the first did not', () => {
    const without = run({ limitDeclared: false });
    const with_ = run({ limit: 200 });
    const result = compare(without, with_);
    expect(result.blame?.kind).toBe('input-added');
    expect(result.blame?.path).toBe('limit.declared');
    expect(result.blame?.expected).toBeNull();
  });

  it('reports an input the first run recorded and the second did not', () => {
    const result = compare(run({ limit: 200 }), run({ limitDeclared: false }));
    expect(result.blame?.kind).toBe('input-removed');
    expect(result.blame?.actual).toBeNull();
  });

  it('blames an input before a unit, since the input usually explains the units', () => {
    const first = run({ tags: new Set(['hard']), units: ['case-1', 'case-2'] });
    const second = run({ tags: new Set(['smoke']), units: ['case-1'] });
    const result = compare(first, second);
    expect(result.blame?.kind).toBe('input-changed');
    expect(result.divergences.some((entry) => entry.kind === 'unit-removed')).toBe(true);
  });

  it('includes the value change as its own divergence', () => {
    const result = compare(run({ value: 0.81 }), run({ tags: new Set(['smoke']), value: 0.94 }));
    const valueEntry = result.divergences.find((entry) => entry.kind === 'value-changed');
    expect(valueEntry?.expected).toBe('0.81');
    expect(valueEntry?.actual).toBe('0.94');
  });
});

describe('the case a boolean cannot express', () => {
  it('calls a matching closure with a different number unexplained, not reproduced', () => {
    const first = run({ value: 0.8134 });
    const second = run({ value: 0.762 });

    const result = compare(first, second);
    expect(result.closureMatched).toBe(true);
    expect(result.verdict).toBe('unexplained');
    expect(result.valueMatched).toBe(false);
  });

  it('says the receipt is incomplete rather than blaming the run', () => {
    const text = compare(run({ value: 0.81 }), run({ value: 0.76 })).explain();
    expect(text).toContain('the closure over accuracy.mean matched but the number did not');
    expect(text).toContain('the receipt is incomplete');
    expect(text).toContain('never recorded');
  });

  it('flags a matching number over different inputs as a coincidence, not a reproduction', () => {
    const first = run({ tags: new Set(['hard']), value: 0.8 });
    const second = run({ tags: new Set(['smoke']), value: 0.8 });

    const result = compare(first, second);
    expect(result.verdict).toBe('diverged');
    expect(result.valueMatched).toBe(true);
    expect(result.notes.some((note) => note.message.includes('coincidence'))).toBe(true);
  });
});

describe('provenance is reported as a note, not as a divergence', () => {
  it('notes an origin change that left the value alone', () => {
    const first = openReceipt('m').declare('a', 1).resolve('c', 8, 'cpu count').observe('u').seal(1);
    const second = openReceipt('m').declare('a', 1).resolve('c', 8, 'CI env var').observe('u').seal(1);

    const result = compare(first, second);
    expect(result.verdict).toBe('reproduced');
    expect(result.divergences).toEqual([]);
    expect(result.notes[0]?.path).toBe('c');
    expect(result.notes[0]?.message).toContain('origin changed');
  });

  it('notes a tier change that left the value alone', () => {
    const first = openReceipt('m').declare('c', 8).observe('u').seal(1);
    const second = openReceipt('m').resolve('c', 8, 'cpu count').observe('u').seal(1);

    const result = compare(first, second);
    expect(result.verdict).toBe('reproduced');
    expect(result.notes[0]?.message).toContain('tier changed from declared to resolved');
  });
});

describe('comparisons this module refuses', () => {
  it('refuses two receipts about different metrics', () => {
    const accuracy = openReceipt('accuracy.mean').declare('a', 1).observe('u').seal(1);
    const latency = openReceipt('latency.p95').declare('a', 1).observe('u').seal(1);
    try {
      compare(accuracy, latency);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('METRIC_MISMATCH');
      expect((error as ReceiptError).message).toContain('wrong pair of files');
    }
  });

  it('refuses two receipts written in different format versions', () => {
    const first = run();
    const second = { ...run(), version: 2 } as Receipt;
    try {
      compare(first, second);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('VERSION_MISMATCH');
    }
  });

  it('refuses a negative or NaN tolerance', () => {
    expect(() => compare(run(), run(), { tolerance: -1 })).toThrow(/zero or greater/);
    expect(() => compare(run(), run(), { tolerance: NaN })).toThrow(ReceiptError);
    expect(() => compare(run(), run(), { tolerance: Infinity })).toThrow(ReceiptError);
  });

  it('refuses two receipts that share a closure while disagreeing about their inputs', () => {
    const first = run();
    const tampered = { ...run({ tags: new Set(['smoke']) }), closure: first.closure } as Receipt;
    try {
      compare(first, tampered);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('CORRUPT_RECEIPT');
    }
  });
});

describe('the report stays readable', () => {
  it('lists at most ten changed units and counts the rest', () => {
    const many = Array.from({ length: 40 }, (_unused, index) => `case-${String(index).padStart(3, '0')}`);
    const first = run({ units: many });
    const second = run({ units: many.slice(0, 5) });

    const result = compare(first, second);
    expect(result.divergences).toHaveLength(35);
    const text = result.explain();
    expect(text).toContain('and 25 more');
    expect(text).toContain('35 units stopped reporting');
  });

  it('reports the tolerance in the explanation when one was given', () => {
    const text = compare(run({ value: 0.8 }), run({ value: 0.9 }), { tolerance: 0.01 }).explain();
    expect(text).toContain('tolerance 0.01');
  });
});
