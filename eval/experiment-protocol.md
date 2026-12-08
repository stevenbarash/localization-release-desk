# Development experiment: blind human key, then Jev

**Protocol:** `lrd-dev-jev/1.0` · **Scope:** development only · **Status:** prepared; no human judgments or live model results yet.

**Coordinator only.** Give reviewers a standalone copy of the [blank worksheet](review/development-blind.md), not this page, the repository link, the fixtures, or the comparison report. The question is whether Jev adds useful detection or resolves baseline abstentions on these frozen English/Russian policy contrasts without introducing false flags. This pilot is diagnostic, not a calibration study, production release gate, or translation approval.

## Lock the inputs

| Item | Locked value |
| --- | --- |
| Evaluator Git revision | `9bf95a3c1382a788763390e75587632020a9b829` (the parent of this handoff; the handoff does not change evaluator code or data) |
| Full [fixture JSON](data/policy-cases.json), raw SHA-256 | `92ca0f1113762286118348c53634b2591338c399b1fdcdac01e0a99cc661ffc9` |
| Selected development rows, `fixtures.selectedSha256` | `6dcbc82c92ae888bc7bc1b74300568c21f01815c50e045280427fdc979743679` |
| [Baseline source](evaluation.js), SHA-256 | `ffe2ec9562a6f44ed74380a705888bd5cd990914fef03686b322d83ad80e966b` |
| Rubric/version and SHA-256 | `return-policy-semantics-v1` · `a7d7fc59da6dc5082b4039ecdecb6746c7b8b4b10119ecd239fa165bdaa957a8` |
| Raw blind JSON export, SHA-256 | `6bd2ce0b4bf2384e963ee9635a9c67a430f1c3b2d6667d3fab3d4feb0c6a33dd` |
| Raw offline comparison JSON, SHA-256 | `fed6711f587e587e1c58b039be928dc567069895d3a1d08f79f498ab00b687e3` |
| Blank Markdown worksheet, SHA-256 | `d0060fbfdf346e7184272d438abc2745769af52d3445597eb1c3c9fc900f663a` |
| TypeSafe SDK and model | `@typesafe-ai/sdk@0.7.0` · `jev-1.14.0` (no alias) |
| Provisional per-dimension thresholds | `pYes ≤ 0.30`: flag; `pYes ≥ 0.70`: pass; between them: abstain |
| Run budget and unit of analysis | 10 case rows / 8 distinct English–Russian pairs; at most 8 request attempts total, three Noul questions per request, no retries |

Make a private local run directory from the repo root. These commands export the actual development inputs without making a model call. Compare the output hashes with the table and stop if they differ; do not overwrite an earlier run. Record both the evaluator revision above and the checked-out handoff commit in the run manifest.

```sh
umask 077
run_dir=$(mktemp -d "${TMPDIR:-/tmp}/lrd-dev-jev.XXXXXXXX")
pnpm eval:compare --split development --review-packet "$run_dir/blind-export.json" > "$run_dir/baseline.json"
shasum -a 256 eval/data/policy-cases.json eval/review/development-blind.md "$run_dir/blind-export.json" "$run_dir/baseline.json"
```

## Stage 1 — collect and lock the human key

1. Share only the blank worksheet with bilingual reviewers. Give each reviewer their own copy and ask them to return it privately, without discussing answers or consulting another reviewer, any judge, or the fixture key. Review all 10 rows in the given order; do not collapse repeated passages while collecting labels. If a reviewer already knows the key or has seen automated results, record the exposure and do not count that worksheet as blind.
2. Prefer two independent bilingual reviewers. Preserve each original returned worksheet unchanged, with an alias, UTC receipt time, and SHA-256. Record reviewer count and missing answers. One complete blind worksheet can support a **single-reviewer pilot** if the coordinator records that limitation and authorizes proceeding; never call it consensus or estimate inter-reviewer agreement from it. With no complete blind worksheet, stop before Jev.
3. Check completeness before adjudication: one answer per review ID for timing, Final Sale eligibility, no new requirement, and duration; allowed answers are `yes`, `no`, and `unclear`. A blank is missing, not `unclear`. A reviewer may correct missing cells before the lock; preserve both submissions. Count original yes/no/unclear by axis and, with multiple reviewers, report exact agreement out of overlapping answered rows per axis, including how many involve an `unclear`. Keep a dissent log keyed by `reviewId` and axis.
4. Resolve dissent **while still blind**. An adjudicator rereads the English and Russian, records the disputed answers and short textual evidence, and records a justified decision or leaves the answer `unclear`. Do not consult author labels or machine output to settle a dispute. Preserve the original judgments and reasons even when the final key differs. If identical English/Russian pairs get different answers, document that inconsistency; do not silently replace one row with the other.
5. Save `final-key.json` privately in the run directory and record its SHA-256 and UTC lock time before revealing fixture labels or running Jev. Use exactly the keys below. Keep the dissent log separately; `reason` should cite the words behind each `no` or `unclear` and reference the dissent log if applicable. Seal file bytes by hashing, not by overwriting originals. Log any necessary corrections as a new key version with a new hash; a post-model correction cannot replace the preregistered key for this experiment.

| `final-key.json` field | Required contents |
| --- | --- |
| `protocolVersion` | `lrd-dev-jev/1.0` |
| `packetSha256` | Hash of the blank **Markdown** worksheet from the lock table |
| `lockedAtUtc` | ISO 8601 UTC timestamp for the human-key lock |
| `decisions` | Array of 10 objects, each with `reviewId`, `timing`, `eligibility`, `noAddedCondition`, `duration`, and `reason`. The four answers are strings: `yes`, `no`, or `unclear`; `reason` is a string, nonblank for any row with a `no` or `unclear`. |

Record the checksum sidecar immediately after locking the key:

```sh
(cd "$run_dir" && shasum -a 256 final-key.json > final-key.sha256)
```

## Stage 2 — one bounded Jev run

Only after Stage 1 is locked, verify that `final-key.sha256` matches, the locked inputs above still match, the API key is present, and the run operator has explicit authorization for the potentially billable development requests. Do not source a credentials file, print the key, change the environment configuration, or run the legacy translator-side `eval:live`. A presence check says nothing about validity:

```sh
node -e 'console.log(Boolean(process.env.TYPESAFE_API_KEY?.trim()))'
```

If it prints `false`, stop and record Jev as not assessed. If all gates pass, record the start time and run **once** in that same shell; keep the output, stderr, and exit status even if it fails. Do not run this snippet as part of worksheet verification.

```sh
(cd "$run_dir" && shasum -a 256 -c final-key.sha256) &&
  test ! -e "$run_dir/jev.json" &&
  (
    if pnpm eval:jev --split development --max-requests 8 > "$run_dir/jev.json" 2> "$run_dir/jev.stderr"; then
      exit_code=0
    else
      exit_code=$?
    fi
    printf '%s\n' "$exit_code" > "$run_dir/jev.exit"
  )
```

The three questions see only English/Russian text; the two repeated pairs reuse their first results. No notes, human judgments, author labels, IDs, or expected policy values are sent. A missing key or service failure is not a low-confidence answer: retain `not_assessed`, any partial results, and actual attempt count. Do not retry to complete the matrix or because a result is surprising. Preserve reported input/output tokens and usage coverage; do not infer dollar cost from missing or partial usage. A failed attempt may still be billable.

## Compare with the locked human key

**The existing CLI scores against fixture-author labels.** Its `label`, `outcome`, `contrasts`, and summary agreement counts are not human comparisons. Keep the raw reports unchanged. The separate join below takes the human answer by opaque `reviewId` and uses only evaluator statuses (plus Jev's raw probability). A join mismatch is an error, not a dropped row. Review this output privately; it does not modify the canonical fixture labels. If the Jev run did not yield a valid report, retain that failure separately and use `baseline.json` as the third input for a baseline-only join: its Jev statuses are all `not_assessed`.

```sh
(cd "$run_dir" && shasum -a 256 -c final-key.sha256) &&
node --input-type=module - "$run_dir/final-key.json" "$run_dir/baseline.json" "$run_dir/jev.json" > "$run_dir/against-human.json" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const [key, baseline, jev] = process.argv.slice(2).map((file) => JSON.parse(readFileSync(file, 'utf8')));
assert.equal(key.protocolVersion, 'lrd-dev-jev/1.0');
assert.equal(key.packetSha256, 'd0060fbfdf346e7184272d438abc2745769af52d3445597eb1c3c9fc900f663a');
assert.match(key.lockedAtUtc, /^\d{4}-\d{2}-\d{2}T.+Z$/);
assert.ok(Number.isFinite(Date.parse(key.lockedAtUtc)));
assert.equal(baseline.jev.status, 'not_requested');
for (const report of [baseline, jev]) {
  assert.equal(report.reportVersion, 1);
  assert.equal(report.split, 'development');
  assert.equal(report.fixtures.selectedSha256, '6dcbc82c92ae888bc7bc1b74300568c21f01815c50e045280427fdc979743679');
  assert.equal(report.baseline.sha256, 'ffe2ec9562a6f44ed74380a705888bd5cd990914fef03686b322d83ad80e966b');
  assert.equal(report.rubric.sha256, 'a7d7fc59da6dc5082b4039ecdecb6746c7b8b4b10119ecd239fa165bdaa957a8');
  assert.equal(report.jev.model, 'jev-1.14.0');
  assert.equal(report.jev.sdkVersion, '0.7.0');
  assert.deepEqual(report.jev.thresholds, { flagAtOrBelow: 0.3, passAtOrAbove: 0.7, status: 'provisional' });
}
assert.ok(Number.isInteger(jev.jev.requests.attempted) && jev.jev.requests.attempted >= 0 && jev.jev.requests.attempted <= 8);

function index(rows) {
  assert.equal(rows.length, 10);
  const entries = new Map(rows.map((row) => [row.reviewId, row]));
  assert.equal(entries.size, 10, 'duplicate reviewId');
  return entries;
}
const humans = index(key.decisions);
const modelRows = index(jev.cases);
const baseRows = index(baseline.cases);
const fixtureToReview = new Map(baseline.cases.map((row) => [row.id, row.reviewId]));
const axes = ['timing', 'eligibility', 'noAddedCondition', 'duration'];
const durationStatus = { pass: 'pass', fail: 'flag', human_review: 'abstain', not_assessed: 'not_assessed' };
function compare(human, status, pYes) {
  assert.ok(['pass', 'flag', 'abstain', 'not_assessed'].includes(status), `Unknown evaluator status: ${status}`);
  const outcome = human === 'unclear' ? 'human_unclear'
    : status === 'abstain' || status === 'not_assessed' ? status
    : status === 'pass' ? (human === 'yes' ? 'match' : 'missed_defect')
    : (human === 'no' ? 'match' : 'false_flag');
  return { status, outcome, ...(pYes === undefined ? {} : { pYes }) };
}
const cases = Array.from(baseRows, ([reviewId, row]) => {
  const human = humans.get(reviewId);
  const model = modelRows.get(reviewId);
  assert.ok(human && model?.id === row.id, `Unmatched ID: ${reviewId}`);
  assert.equal(typeof human.reason, 'string');
  if (axes.some((axis) => human[axis] !== 'yes')) assert.ok(human.reason.trim(), `Missing reason: ${reviewId}`);
  const checks = Object.fromEntries(axes.map((axis) => {
    const answer = human[axis];
    assert.ok(['yes', 'no', 'unclear'].includes(answer), `Invalid human answer: ${reviewId}/${axis}`);
    const rule = axis === 'duration' ? durationStatus[row.hardChecks.number.status] : row.semantics[axis].baseline.status;
    const judge = axis === 'duration' ? { status: 'not_assessed' } : model.semantics[axis].jev;
    return [axis, { human: answer, baseline: compare(answer, rule), jev: compare(answer, judge.status, judge.pYes) }];
  }));
  const inputReviewId = row.sameInputAs === null ? reviewId : fixtureToReview.get(row.sameInputAs);
  assert.ok(inputReviewId, `Unmatched repeated input: ${reviewId}`);
  return { reviewId, inputReviewId, schemaValid: row.hardChecks.schema.valid, reason: human.reason, checks };
});
console.log(JSON.stringify({ protocolVersion: key.protocolVersion, packetSha256: key.packetSha256, lockedAtUtc: key.lockedAtUtc, jevStatus: jev.jev.status, jevRequests: jev.jev.requests, cases }, null, 2));
JS
```

### Count and triage

- **First report coverage:** total cases = 10, distinct input pairs = 8, attempted requests / 8, cases schema-valid / 10, and human missing/unclear by axis. Report duration over all 10 case rows separately; Jev never grades it. For the three semantic axes, group by `inputReviewId` and count each group once per axis and method. Keep the 10-row audit trail; the two repetitions are note-isolation controls, not independent observations.
- **Report per method and semantic axis:** for each unique input, if repeat human decisions are not the same determinate `yes` or `no`, count the group as unresolved human evidence (not an evaluator error). Show evaluator `abstain` and `not_assessed` separately, including when the human answer is unresolved. For evaluator decisions against determinate human answers, report `match`, `missed_defect` over human **no** inputs with definite evaluator decisions, and `false_flag` over human **yes** inputs with definite evaluator decisions. Show each numerator and denominator, including zeroes; if a denominator is zero, report `n/a` instead of a rate. Report the paired sample size separately when both evaluators made definite calls. Do not average unrelated axes or claim statistical independence.
- **Review disagreements by ID:** prioritize unsupported eligibility/restrictions and changed start events. A `pass` on human `no` is a missed defect, a `flag` on human `yes` is a false flag. For every missed defect, false flag, or abstention, record the source/draft span, the human reason, evaluator statuses, and observed Jev probability if present. Compare to the separately labeled author key; if the key differs, flag a fixture-author/human disagreement without changing the frozen files. For inconsistent repeat labels, human uncertainty, or insufficient bilingual evidence, keep the case unresolved and retain the dissent. Treat SDK outages, malformed answers, and exhausted budgets as coverage issues, not semantic mistakes.
- **Outcome:** list where Jev correctly resolved a baseline abstention or caught an uncovered defect and where it introduced a false flag, missed a defect, or left a known defect unresolved. A note-only repeat is not a second model vote or evidence of resistance to misleading notes. Decide whether to stop, revise and run a new preregistered development experiment, or freeze a candidate for a later separately authorized holdout. Do not open or run holdout from this protocol. Before any future holdout, freeze the development outcome, implementation/rubric/model/thresholds, input hashes, metrics, and stopping rules; do not reuse a holdout for tuning.

## Preserve the evidence privately

Keep the input manifest, raw blind export, blank worksheet, original reviewer submissions, dissent log, sealed key and its checksum, original baseline and Jev reports, stderr/exit status, joined comparisons and decision summary in the approved private run directory. Record UTC export/lock/run times, aliases only, command lines and exit statuses, Git revisions, and SHA-256 hashes of the exact saved bytes. Hash each new artifact before sharing or archiving; never overwrite raw artifacts with redacted or re-scored versions. If a summary is shared, include counts and short synthetic evidence only; omit reviewer identity, private responses, provider diagnostics, and any credentials. Do not commit filled worksheets, reviewer data, keys, or live provider artifacts. No real customer text or credentials belong in the packet or request state.

The [coordinator labeling protocol](policy-label-protocol.md) explains the original synthetic fixture design. Open its key only after the human answers are locked. This experiment does not substitute for bilingual signoff on a release.
