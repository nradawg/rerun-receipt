/**
 * rerun-receipt: close over every input that determined a reported number, and
 * name the exact input that diverged when the second run disagrees.
 *
 * The obvious receipt is `sha256(JSON.stringify(config))`. It fails twice over.
 *
 * First, the serialization erases the config parts most able to move a score. A
 * Set of tag filters serializes to `{}`, so a run restricted to hard and
 * long-context cases and a run restricted to smoke tests carry byte-identical
 * digests over disjoint case sets. Keys holding `undefined` vanish, so an
 * explicit `limit: undefined` and an absent `limit` agree while one resolved to
 * 200 cases and the other to 5000. And key order follows insertion, so
 * semantically identical configs disagree often enough that teams learn to
 * ignore mismatches entirely.
 *
 * Second, and worse, a digest over declared inputs is not a closure over the
 * number. An `auto` concurrency setting resolving to 8 on CI and 4 on a laptop,
 * the scorer's own version, and the set of case ids that actually returned
 * verdicts all move the mean while the digest holds still. The second run then
 * reproduces the receipt and not the score, and the receipt is read as proof
 * that it did.
 *
 * So this module does three things:
 *
 *   A canonical encoder that is type-tagged, length-prefixed, and
 *   order-normalized, and that refuses any value it cannot represent
 *   faithfully rather than approximating it.
 *
 *   A builder with four tiers (declared, resolved, component, environment) plus
 *   a participation set, which refuses to seal while a deferred input is still
 *   unresolved, while no unit has reported, or while the number is not finite.
 *
 *   A comparison with three verdicts, because the interesting outcome is the
 *   one a boolean cannot express: the closure matched and the number did not,
 *   which means the receipt is incomplete and is reported as `unexplained`
 *   rather than as a reproduction.
 *
 * @example
 * ```ts
 * import { openReceipt, compare } from 'rerun-receipt';
 *
 * const run = openReceipt('accuracy.mean');
 * run.declare('filters.tags', new Set(['hard', 'long-context']));
 * run.declare('limit', undefined);
 * run.defer('concurrency', 'the config says auto');
 * run.component('scorer', { name: 'exact-match', version: '2.1.0' });
 *
 * run.resolve('concurrency', 8, 'auto resolved from cpu count');
 * run.resolve('limit', 200, 'default applied because limit was undefined');
 *
 * for (const verdict of verdicts) run.observe(verdict.caseId);
 *
 * const receipt = run.seal(mean(verdicts));
 * const result = compare(receipt, secondRunReceipt);
 * if (result.verdict !== 'reproduced') console.error(result.explain());
 * ```
 */
export { ReceiptError } from './errors.js';
export type { ReceiptErrorCode } from './errors.js';

export { canonicalize, display, sha256 } from './canonical.js';

export {
  RECEIPT_VERSION,
  ReceiptBuilder,
  openReceipt,
  parseReceipt,
  serializeReceipt,
} from './receipt.js';
export type { ComponentIdentity, InputRecord, Participation, Receipt, Tier } from './receipt.js';

export { compare } from './compare.js';
export type { Comparison, CompareOptions, Divergence, DivergenceKind, Note } from './compare.js';
