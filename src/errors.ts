/**
 * A single error type with a machine-readable code.
 *
 * Every refusal in this module is a refusal to guess. A receipt whose
 * contents were guessed at is worse than no receipt, because it will be
 * read as evidence. So the codes below all describe a situation where the
 * library could have silently picked something and chose not to.
 */
export type ReceiptErrorCode =
  /** A value was handed in that has no faithful canonical form. */
  | 'UNCANONICAL_VALUE'
  /** A value referenced itself, so it has no finite encoding. */
  | 'CYCLE'
  /** A value nested deeper than the encoder will walk. */
  | 'DEPTH_LIMIT'
  /** Two distinct Map keys encode identically, so entry order is undefined. */
  | 'AMBIGUOUS_MAP_KEY'
  /** An input path was empty, padded, or contained a control character. */
  | 'BAD_PATH'
  /** The same path was recorded twice. */
  | 'DUPLICATE_INPUT'
  /** A deferred input was never resolved before sealing. */
  | 'UNRESOLVED_DEFERRAL'
  /** A unit id was empty or padded. */
  | 'BAD_UNIT'
  /** The same unit reported a verdict twice. */
  | 'DUPLICATE_UNIT'
  /** Sealing was attempted with no inputs or no units. */
  | 'EMPTY_RECEIPT'
  /** The builder was used after it was sealed. */
  | 'SEALED'
  /** The reported number was not finite. */
  | 'BAD_VALUE'
  /** A required origin or reason string was empty. */
  | 'BAD_ORIGIN'
  /** A component identity was missing a name or a version. */
  | 'BAD_COMPONENT'
  /** Two receipts describe different metrics and cannot be compared. */
  | 'METRIC_MISMATCH'
  /** Two receipts were written by different versions of this format. */
  | 'VERSION_MISMATCH'
  /** A comparison tolerance was negative, NaN, or not a number. */
  | 'BAD_TOLERANCE'
  /** A serialized receipt did not survive its own integrity check. */
  | 'CORRUPT_RECEIPT';

export class ReceiptError extends Error {
  readonly code: ReceiptErrorCode;

  constructor(code: ReceiptErrorCode, message: string) {
    super(message);
    this.name = 'ReceiptError';
    this.code = code;
  }
}
