import { describe, expect, it } from 'vitest';
import { ReceiptError, compare, openReceipt, parseReceipt, serializeReceipt } from '../src/index.js';
import type { Receipt } from '../src/index.js';

function sample(): Receipt {
  const run = openReceipt('accuracy.mean');
  run.declare('filters.tags', new Set(['hard', 'long-context']));
  run.declare('limit', undefined);
  run.defer('concurrency', 'the config says auto');
  run.component('scorer', { name: 'exact-match', version: '2.1.0' });
  run.environment('node.major', 20);
  run.resolve('concurrency', 8, 'auto resolved from cpu count');
  for (const unit of ['case-1', 'case-2', 'case-3']) run.observe(unit);
  return run.seal(0.8134);
}

/** Edit one field of the serialized form without touching anything else. */
function edited(mutate: (body: Record<string, unknown>) => void): string {
  const body = JSON.parse(serializeReceipt(sample())) as Record<string, unknown>;
  mutate(body);
  return JSON.stringify(body);
}

describe('round trip', () => {
  it('reads back a receipt that compares equal to the original', () => {
    const original = sample();
    const restored = parseReceipt(serializeReceipt(original));

    expect(restored.closure).toBe(original.closure);
    expect(restored.value).toBe(original.value);
    expect(restored.metric).toBe(original.metric);
    expect(restored.inputs).toEqual(original.inputs);
    expect(restored.participation).toEqual(original.participation);
    expect(compare(original, restored).verdict).toBe('reproduced');
  });

  it('freezes the receipt it read back', () => {
    expect(Object.isFrozen(parseReceipt(serializeReceipt(sample())))).toBe(true);
  });

  it('keeps the tier and origin of every input across the round trip', () => {
    const restored = parseReceipt(serializeReceipt(sample()));
    const concurrency = restored.inputs.find((input) => input.path === 'concurrency');
    expect(concurrency?.tier).toBe('resolved');
    expect(concurrency?.origin).toBe('auto resolved from cpu count');
    expect(restored.inputs.find((input) => input.path === 'limit')?.display).toBe('undefined');
  });
});

describe('a receipt that cannot be verified is refused', () => {
  it('refuses text that is not JSON', () => {
    try {
      parseReceipt(serializeReceipt(sample()).slice(0, 80));
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('CORRUPT_RECEIPT');
      expect((error as ReceiptError).message).toContain('truncated');
    }
  });

  it('refuses a receipt whose recorded value was edited after sealing', () => {
    try {
      parseReceipt(edited((body) => (body['value'] = 0.99)));
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('CORRUPT_RECEIPT');
      expect((error as ReceiptError).message).toContain('not the one this receipt was sealed over');
    }
  });

  it('refuses a receipt whose canonical encoding was edited', () => {
    try {
      parseReceipt(
        edited((body) => {
          const inputs = body['inputs'] as Array<Record<string, unknown>>;
          const first = inputs[0];
          if (first !== undefined) first['canonical'] = 'd:4';
        }),
      );
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).message).toContain('does not match its own canonical encoding');
    }
  });

  it('refuses a receipt whose inputs were reordered', () => {
    expect(() =>
      parseReceipt(
        edited((body) => {
          body['inputs'] = (body['inputs'] as unknown[]).slice().reverse();
        }),
      ),
    ).toThrow(/not in sorted order/);
  });

  it('refuses a receipt with a case quietly dropped from the participation list', () => {
    expect(() =>
      parseReceipt(
        edited((body) => {
          const participation = body['participation'] as Record<string, unknown>;
          participation['units'] = (participation['units'] as string[]).slice(0, 2);
          participation['count'] = 2;
        }),
      ),
    ).toThrow(/participation digest does not match/);
  });

  it('refuses a receipt whose unit count disagrees with its unit list', () => {
    expect(() =>
      parseReceipt(
        edited((body) => {
          (body['participation'] as Record<string, unknown>)['count'] = 99;
        }),
      ),
    ).toThrow(/claims 99 participating units but lists 3/);
  });

  it('refuses a receipt listing the same unit twice', () => {
    expect(() =>
      parseReceipt(
        edited((body) => {
          const participation = body['participation'] as Record<string, unknown>;
          participation['units'] = ['case-1', 'case-1', 'case-2', 'case-3'];
          participation['count'] = 4;
        }),
      ),
    ).toThrow(/appears twice/);
  });

  it('refuses a receipt whose closure digest was replaced', () => {
    expect(() =>
      parseReceipt(
        edited((body) => {
          body['closure'] = 'a'.repeat(64);
        }),
      ),
    ).toThrow(/edited or truncated the file/);
  });

  it('refuses a receipt written in a future format version', () => {
    try {
      parseReceipt(edited((body) => (body['version'] = 2)));
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ReceiptError).code).toBe('VERSION_MISMATCH');
    }
  });

  it('refuses a receipt with an unknown tier', () => {
    expect(() =>
      parseReceipt(
        edited((body) => {
          const inputs = body['inputs'] as Array<Record<string, unknown>>;
          const first = inputs[0];
          if (first !== undefined) first['tier'] = 'guessed';
        }),
      ),
    ).toThrow(/does not know how to interpret/);
  });

  it('refuses a receipt stripped of its inputs', () => {
    expect(() => parseReceipt(edited((body) => (body['inputs'] = [])))).toThrow(/no inputs/);
  });

  it('refuses a receipt whose value is no longer a finite number', () => {
    expect(() => parseReceipt(edited((body) => (body['value'] = null)))).toThrow(/not a finite number/);
  });

  it('refuses a bare JSON array', () => {
    expect(() => parseReceipt('[]')).toThrow(/must be a JSON object/);
  });
});
