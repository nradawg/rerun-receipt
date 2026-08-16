import { describe, expect, it } from 'vitest';
import { ReceiptError, openReceipt } from '../src/index.js';
import type { Receipt } from '../src/index.js';

function completeRun(overrides: { concurrency?: number; scorer?: string; units?: string[] } = {}): Receipt {
  const run = openReceipt('accuracy.mean');
  run.declare('filters.tags', new Set(['hard', 'long-context']));
  run.defer('concurrency', 'the config says auto');
  run.component('scorer', { name: 'exact-match', version: overrides.scorer ?? '2.1.0' });
  run.resolve('concurrency', overrides.concurrency ?? 8, 'auto resolved from cpu count');
  for (const unit of overrides.units ?? ['case-1', 'case-2', 'case-3']) run.observe(unit);
  return run.seal(0.75);
}

describe('sealing', () => {
  it('sorts inputs by path and records the tier of each', () => {
    const receipt = completeRun();
    expect(receipt.inputs.map((input) => input.path)).toEqual(['concurrency', 'filters.tags', 'scorer']);
    expect(receipt.inputs.map((input) => input.tier)).toEqual(['resolved', 'declared', 'component']);
  });

  it('produces the same closure for two runs that saw the same inputs', () => {
    expect(completeRun().closure).toBe(completeRun().closure);
  });

  it('sorts the participating units regardless of the order they reported in', () => {
    const forwards = completeRun({ units: ['case-1', 'case-2', 'case-3'] });
    const backwards = completeRun({ units: ['case-3', 'case-1', 'case-2'] });
    expect(backwards.participation.units).toEqual(['case-1', 'case-2', 'case-3']);
    expect(forwards.closure).toBe(backwards.closure);
  });

  it('freezes the sealed receipt', () => {
    const receipt = completeRun();
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(Object.isFrozen(receipt.inputs)).toBe(true);
    expect(Object.isFrozen(receipt.participation.units)).toBe(true);
  });

  it('keeps the reported value out of the closure on purpose', () => {
    const low = openReceipt('m').declare('a', 1).observe('u1').seal(0.1);
    const high = openReceipt('m').declare('a', 1).observe('u1').seal(0.9);
    expect(low.closure).toBe(high.closure);
    expect(low.value).not.toBe(high.value);
  });

  it('keeps origin out of the closure, since provenance does not move the number', () => {
    const fromHost = openReceipt('m').declare('a', 1).resolve('c', 8, 'cpu count').observe('u').seal(1);
    const byHand = openReceipt('m').declare('a', 1).resolve('c', 8, 'written in the config').observe('u').seal(1);
    expect(fromHost.closure).toBe(byHand.closure);
  });
});

describe('refusing to seal an incomplete closure', () => {
  it('refuses while a deferred input is unresolved, naming the path and the reason', () => {
    const run = openReceipt('accuracy.mean');
    run.declare('filters.tags', new Set(['hard']));
    run.defer('concurrency', 'the config says auto');
    run.observe('case-1');
    try {
      run.seal(0.5);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('UNRESOLVED_DEFERRAL');
      expect((error as ReceiptError).message).toContain('concurrency');
      expect((error as ReceiptError).message).toContain('the config says auto');
    }
  });

  it('reports which paths are still unresolved before sealing', () => {
    const run = openReceipt('m');
    run.defer('concurrency', 'auto');
    run.defer('limit', 'not set');
    expect(run.unresolved).toEqual(['concurrency', 'limit']);
    run.resolve('limit', 200, 'default');
    expect(run.unresolved).toEqual(['concurrency']);
  });

  it('refuses a receipt with no inputs', () => {
    const run = openReceipt('m');
    run.observe('case-1');
    try {
      run.seal(1);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('EMPTY_RECEIPT');
      expect((error as ReceiptError).message).toContain('matches every other receipt over nothing');
    }
  });

  it('refuses a receipt with no observed units', () => {
    const run = openReceipt('m').declare('a', 1);
    try {
      run.seal(1);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('EMPTY_RECEIPT');
      expect((error as ReceiptError).message).toContain('5000 cases from a run over 5');
    }
  });

  it('refuses a non-finite reported value', () => {
    const run = openReceipt('m').declare('a', 1).observe('u');
    expect(() => run.seal(NaN)).toThrow(/not a finite number/);
  });
});

describe('refusing ambiguity while building', () => {
  it('refuses two values at the same path', () => {
    const run = openReceipt('m').declare('limit', 200);
    try {
      run.declare('limit', 5000);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('DUPLICATE_INPUT');
      expect((error as ReceiptError).message).toContain('already recorded as declared with value 200');
    }
  });

  it('refuses a declare on a path that was deferred', () => {
    const run = openReceipt('m').defer('concurrency', 'the config says auto');
    expect(() => run.declare('concurrency', 8)).toThrow(/Use resolve\(\)/);
  });

  it('refuses a defer on a path that already has a value', () => {
    const run = openReceipt('m').declare('concurrency', 8);
    expect(() => run.defer('concurrency', 'auto')).toThrow(/already has a recorded value/);
  });

  it('refuses the same defer twice', () => {
    const run = openReceipt('m').defer('concurrency', 'auto');
    expect(() => run.defer('concurrency', 'auto')).toThrow(/already deferred/);
  });

  it('refuses a resolved value with no origin', () => {
    const run = openReceipt('m');
    try {
      run.resolve('concurrency', 8, '   ');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('BAD_ORIGIN');
    }
  });

  it('refuses a component with no version', () => {
    const run = openReceipt('m');
    try {
      run.component('scorer', { name: 'exact-match', version: '' });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('BAD_COMPONENT');
      expect((error as ReceiptError).message).toContain('most common hole');
    }
  });

  it('refuses a component with no name', () => {
    const run = openReceipt('m');
    expect(() => run.component('scorer', { name: '', version: '1.0.0' })).toThrow(/needs both a name and a version/);
  });

  it('refuses a padded or empty path', () => {
    const run = openReceipt('m');
    expect(() => run.declare(' limit', 1)).toThrow(/no surrounding whitespace/);
    expect(() => run.declare('', 1)).toThrow(/non-empty string/);
    expect(() => run.declare('a\nb', 1)).toThrow(/control characters/);
  });

  it('refuses an empty metric name', () => {
    expect(() => openReceipt('  ')).toThrow(ReceiptError);
  });
});

describe('participation', () => {
  it('refuses to count the same unit twice', () => {
    const run = openReceipt('m').declare('a', 1).observe('case-1');
    try {
      run.observe('case-1');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('DUPLICATE_UNIT');
      expect((error as ReceiptError).message).toContain('denominator');
    }
  });

  it('refuses a padded unit id, which would otherwise read as two cases', () => {
    const run = openReceipt('m').declare('a', 1);
    expect(() => run.observe(' case-1')).toThrow(/no surrounding whitespace/);
    expect(() => run.observe('')).toThrow(/non-empty string/);
  });

  it('counts what has been observed so far', () => {
    const run = openReceipt('m').declare('a', 1);
    expect(run.observed).toBe(0);
    run.observe('case-1').observe('case-2');
    expect(run.observed).toBe(2);
  });

  it('changes the closure when one unit stops reporting', () => {
    const full = completeRun({ units: ['case-1', 'case-2', 'case-3'] });
    const short = completeRun({ units: ['case-1', 'case-2'] });
    expect(full.closure).not.toBe(short.closure);
  });
});

describe('a sealed builder is spent', () => {
  it('refuses further inputs after sealing', () => {
    const run = openReceipt('m').declare('a', 1).observe('u');
    run.seal(1);
    try {
      run.declare('b', 2);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('SEALED');
    }
  });

  it('refuses a second seal', () => {
    const run = openReceipt('m').declare('a', 1).observe('u');
    run.seal(1);
    expect(() => run.seal(1)).toThrow(/already been sealed/);
  });

  it('refuses further observations after sealing', () => {
    const run = openReceipt('m').declare('a', 1).observe('u');
    run.seal(1);
    expect(() => run.observe('u2')).toThrow(/already been sealed/);
  });
});
