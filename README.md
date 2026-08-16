# rerun-receipt

Close over every input that determined a reported number, then check a second run against it and name the exact input that diverged.

```ts
import { openReceipt, compare } from 'rerun-receipt';

const run = openReceipt('accuracy.mean');
run.declare('filters.tags', new Set(['hard', 'long-context']));
run.declare('limit', undefined);
run.defer('concurrency', 'the config says auto');
run.component('scorer', { name: 'exact-match', version: '2.1.0' });

run.resolve('concurrency', 8, 'auto resolved from cpu count');
for (const verdict of verdicts) run.observe(verdict.caseId);

const receipt = run.seal(mean(verdicts));

const result = compare(receipt, secondRun);
if (result.verdict !== 'reproduced') console.error(result.explain());
```

```
rerun-receipt: the second run did not reproduce accuracy.mean.

Expected 0.8134, got 0.762.

1 input diverged:
  concurrency (resolved): expected 8, got 4
      The same declared configuration resolved to a different value on the two runs. This is
      the class of input a config digest holds still for, and it moves the number anyway.

The participating unit set changed: 1 unit stopped reporting, 0 started.
  missing from run 2: case-2
      The number is an aggregate over 3 units in the first run and 2 in the second, so the
      denominators are not the same.
```

## sha256(JSON.stringify(config)) fails twice over

### The serialization erases the parts of a config that move a score

```js
JSON.stringify({ tags: new Set(['hard', 'long-context']) })  // '{"tags":{}}'
JSON.stringify({ tags: new Set(['smoke']) })                 // '{"tags":{}}'
```

Two runs over disjoint case sets, byte-identical digests. The same erasure hits every distinction a config depends on:

| written | JSON | what it meant |
| --- | --- | --- |
| `{ limit: undefined }` | `{}` | resolved to 200 cases |
| `{}` | `{}` | resolved to 5000 cases |
| `NaN`, `Infinity` | `null` | the score came back broken |
| `-0` | `0` | a signed zero from a subtraction |
| `new Date(t)` | `"2026-02-01T..."` | a cutoff, not a string |
| `/hard/i` | `{}` | a filter that matched something |
| `new Map([['exact', 0.5]])` | `{}` | a per scorer threshold |
| `1n` | throws | an id too large for a double |

And in the other direction it preserves something it should not. Key order follows insertion, so two semantically identical configs disagree, and a team that sees a receipt mismatch every time someone reorders two lines in a settings file learns to ignore receipt mismatches.

This module encodes values type-tagged, length-prefixed, and order-normalized instead:

- **Tagged.** A `Date` never collides with the string it prints as, a `Map` never collides with an object holding the same entries, `NaN` never collides with `null`.
- **Length-prefixed.** Every string is written as `s:<len>:<chars>`, so `['ab','c']` cannot encode to the same bytes as `['a','bc']`.
- **Order-normalized.** Object keys and Set members sort by their own encoding, so insertion order is invisible. Array order is kept, because array order is meaningful.

Anything with no faithful encoding is refused rather than approximated: functions, symbols, getters (calling one could return a different answer on the second run), non-enumerable properties, class instances (their private fields are invisible to any structural encoder), cycles, an Invalid Date, an array carrying a non-index property, a `Map` whose distinct keys encode identically, and multi-byte typed arrays, whose bytes are laid out in the running machine's byte order and would therefore make one machine's receipt disagree with another's for a reason that has nothing to do with the run.

### A digest over declared inputs is not a closure over the number

This is the deeper failure, and fixing the encoder does nothing for it. Three whole classes of input sit outside the declared config, and each one moves a mean:

**Values the runtime resolved.** `concurrency: 'auto'` is one declared string that becomes 8 on CI and 4 on a laptop. `limit: undefined` is one declared absence that becomes 200 under one default and 5000 under another. The declared digest holds still across both.

**The code that did the scoring.** The scorer has its own version. Nothing in the config changes when its tie-breaking rule changes, and the mean moves anyway.

**The set of units that actually reported.** The number is an aggregate over the cases that returned verdicts. Four cases timing out is invisible in every config, and it changes the denominator.

So the builder records four tiers (`declare`, `resolve`, `component`, `environment`) plus a participation set, and it refuses to seal an incomplete closure:

- `defer(path, reason)` marks an input as resolving at runtime. Sealing before `resolve` supplies the value throws, and the error names the path and quotes the reason. Filling a deferred path through `declare` instead is also refused, since that would record a constant where the run used whatever the host handed it.
- `resolve` requires an origin string. A recorded 8 with no account of where the 8 came from is the input that config digests already fail to capture.
- `component` requires a version. An unversioned scorer is the single most common hole in a reproducibility receipt.
- `observe` refuses to count the same unit twice, because a double-counted retry changes the denominator while leaving the case list looking complete.
- `seal` refuses a receipt with no inputs (it would match every other receipt with no inputs, and report every run as reproduced), with no observed units, or with a non-finite value.

### The verdict is not a boolean

A boolean collapses three outcomes into two, and the one it loses is the one that matters:

- **`reproduced`**: the closure matches and so does the number.
- **`diverged`**: something in the closure moved. `blame` points at one input, and `explain()` names it, its tier, both values, and why that tier of input can move the number. Inputs are blamed before units, because a changed filter usually explains the missing cases, and a report that leads with 40 missing cases hides the one line that caused them.
- **`unexplained`**: the closure matches and the number does not.

That third verdict is the point of the library. A digest comparison reports it as a pass. It is the opposite of a pass: it is proof that the receipt failed to close over something.

```
rerun-receipt: the closure over accuracy.mean matched but the number did not.

Expected 0.8134, got 0.762.

Every one of the 4 recorded inputs is identical and the same 3 units reported verdicts, so
nothing in this receipt accounts for the difference.
That is not a reproduction. It means the receipt is incomplete: something that moved the
number was never recorded. Common culprits are an unrecorded scorer version, a value
resolved from the host rather than the config, a shuffle seed, and a cache that was warm on
one run and cold on the other.
```

The reported value is deliberately left out of the closure digest. Folding it in would make every mismatch look like an input mismatch and would make `unexplained` undetectable.

A fourth case gets a note rather than a verdict: the closure moved and the number landed in the same place anyway. That is a coincidence over different inputs, not a reproduction, and the note says so.

Provenance differences also get notes rather than divergences. A concurrency of 8 the host resolved and a concurrency of 8 someone typed produce the same number, so a changed `tier` or `origin` at an unchanged value is reported and does not count against reproduction. A report full of differences that cannot have moved the number is a report nobody reads, which is how receipts stop working in the first place.

### Receipts survive a trip through CI

`serializeReceipt` writes JSON for an artifact and `parseReceipt` recomputes everything derivable from the contents: each input digest, the participation digest, the sort order of both lists, and the closure. A truncated, reordered, or hand-edited file is refused at parse time rather than three steps later inside a comparison that would then blame the wrong input. Because the closure excludes the reported value, the serialized form carries a second digest binding the closure to the number, so an artifact whose number was edited after the run is refused too.

## Known limitations

**A receipt is only as complete as the calls you make.** Nothing here can discover an input you never recorded. What it can do is refuse to call a run reproduced when the recorded inputs fail to explain the number, which is the signal that a call is missing.

**Digests detect accident, not forgery.** Every check is a plain sha256 over contents. Anyone who can edit a receipt can recompute its digests. If receipts cross a trust boundary, sign them.

**Participation is stored as a full list of unit ids.** That is what makes it possible to name the case that stopped reporting, and it means receipt size grows with the case count. A run over a million cases produces a large artifact.

**Comparison is per receipt pair, not a history.** There is no notion of a baseline, a trend, or a bisect across many runs.

**The value is compared with an absolute tolerance only.** The default is 0. There is no relative tolerance, because a relative one that this library picked would be a guess about acceptable drift, and that guess would silently absorb real regressions.

**Canonical encodings are not a stable wire format across major versions.** Receipts carry a format version and `compare` refuses to compare across versions rather than guessing at fields that may have changed meaning.

**Very large or deeply nested values are refused rather than summarized.** The walk stops at 64 levels. Record a digest you computed yourself if you need to close over something bigger.

## Test

```bash
npm install
npm test   # 105 tests: canonical encoding, refusals, closure completeness, divergence blame
```

## License

MIT
