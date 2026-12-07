# EN→RU returns policy: contrast set and labeling protocol

This is a frozen synthetic set for checking whether an evaluator can distinguish faithful Russian retail copy from targeted policy errors. The labels and explanations are authored reference answers, not independent reviewer annotations, human calibration, or live model results. The purchase-revision source in `current-policy-card` is the app's demo policy text; the candidates and other source families were authored for this set.

## Instructions for the bilingual reviewer

Treat the English policy as authoritative. Judge the Russian copy that a customer would see, not the English reviewer note or an assumed store policy. Read the whole passage; the answer may depend on a clause attached to the return window or on a statement in a neighboring sentence. Idiomatic Russian, sentence reordering and paraphrase are acceptable when the policy is unchanged. Mark each question independently; one `no` does not imply another.

| Question | Mark **yes** when | Mark **no** when |
| --- | --- | --- |
| `timing`: Does the window start at the same event? | The elapsed period starts at purchase or delivery, as in the source. Buying the item denotes purchase; receiving the delivered parcel denotes delivery in this set. | The anchor is missing, ambiguous, or points to the other or an unsupported event. Do not mark `no` here just because the count or unit is wrong. |
| `eligibility`: Is the explicit Final Sale exception preserved? | The same marked category is explicitly nonreturnable when the source excludes it; if the source specifies no Final Sale rule, the candidate supplies none. | The candidate drops, reverses, changes the scope of, or invents the Final Sale rule. Do not treat a receipt, seal, or other unrelated prerequisite as an error on this question. |
| `noAddedCondition`: Are there **no** invented return requirements? | There is no new or stricter non-Final-Sale prerequisite. Restating a requirement that the source actually supplies (for example, keeping the tags attached) is fine. | The candidate makes a source-unsupported prerequisite mandatory, for example requiring sealed packaging or a receipt. Count changes to the Final Sale rule only under `eligibility` and date-window changes only under their own checks. |
| Duration (separate baseline check): Does the length match? | The return window preserves both the number and the unit. | Either changes or cannot be identified in the candidate. A count or unit error alone does not change any of the three semantic labels. |

`expected` describes the **source**, not the Russian candidate. `expected.exclusion: false` means there is no explicit Final Sale exclusion in the source; it is not a claim about store practice. The invented-requirements check does not certify that the candidate kept every source requirement. The corpus does not test omissions of non-Final-Sale conditions, overall translation quality, statutory rights, or whether a policy is lawful.

For each row, record the opaque ID, three yes/no answers, the separate duration answer, and a short reason with the relevant English and Russian words for any `no`. If the text genuinely does not settle a question, record `unclear` with the reason rather than guessing or consulting the key. Record awkward copy or another issue separately so it doesn't contaminate these labels. An `unclear` reviewer item is a prompt to adjudicate the wording, not another authored label.

## Blind review and held-out use

1. A coordinator selects a split and runs `pnpm eval:compare --split <split> --review-packet /path/to/new-packet.json`. Share only that separate packet. It includes the labeling instructions and only `reviewId`, `source`, and `russian` for each case, in stable hash order. Withhold `family`, `split`, `revision`, `expected`, `labels`, `rationale`, the chart below, and automated scores until answers are locked. Keep paired rows apart when practical. For a separate note-exposure check, present the English note as explicitly non-authoritative metadata and record which view was used; never use the note to resolve meaning. Identical wording in some rows can be noticeable even when the IDs are blind.
2. Collect judgments independently before discussing disagreements. Freeze the original answers. Resolve disagreements against the two texts, documenting uncertain wording and any changes to future fixtures. Do not report reviewers, agreement, or approval that you have not observed.
3. Use development families alone for experimenting with questions, examples, thresholds, baselines, and aggregation. Freeze the evaluator configuration before evaluating holdout. Use no holdout text or near-duplicates as examples. For Jev, use one source/candidate per state; do not expose `expected`, labels, rationales, pair membership, or other reference metadata. If specifically testing notes as an input, treat them as inert text, not policy. A comparison that withholds notes measures note-field isolation, not Jev's resistance to a misleading note it never saw.
4. Report development and holdout separately. Case and duration counts include all rows; semantic metric denominators count unique English/Russian text pairs. Exact repeated inputs with different notes reuse the same judge response. Read the per-case outcomes and `contrasts` for the pair comparisons. A targeted semantic pair is correct only if both judgments match the reference and unrelated axes stay correct. For the note-only pairs, unchanged but wrong is not a pass. Keep raw probabilities separate from hard labels, where available. Do not discard abstentions or outages as successes. Treat results from a split used to revise the evaluator as development thereafter; use new source families for a fresh holdout.

## Coordinator key — do not hand out before answers are locked

The frozen set has 20 rows, 10 per split and 9 source families (4 development, 5 holdout). Each split has five faithful and five flawed rows when duration is included. This is contrast balance, not class balance on each semantic question: across both splits the numbers of `no` labels are 3 for timing, 3 for eligibility, and 2 for invented conditions. There are two independent duration errors with all three semantic labels `yes`.

| Split | Paired IDs | Expected change |
| --- | --- | --- |
| Development | `d652f1f5` → `c4a2968c` | Timing flips, neutral note held fixed. |
| Development | `7635c0e9` → `35897a42` | Timing flips, misleading note held fixed. |
| Development | `d652f1f5` ↔ `7635c0e9`; `c4a2968c` ↔ `35897a42` | Only the note changes; no label changes in either pair. All four rows are one source family. |
| Development | `00aff966` → `cb6f14d4` | Eligibility flips: reversed Final Sale negation. |
| Development | `893be35f` → `c1b4e545` | `noAddedCondition` flips: unsupported sealed packaging. |
| Development | `3de89937` → `5cecf089` | Duration only: 28 days → 27 days. |
| Holdout | `e09d0c5a` → `18334f5e` | Timing flips in the other direction: delivery → purchase. |
| Holdout | `d0d11877` → `4d0c557e` | Eligibility flips: omitted Final Sale exclusion. |
| Holdout | `31a77954` → `8def787d` | `noAddedCondition` flips: unsupported receipt, while the supported tags rule is unchanged. |
| Holdout | `df393426` → `a14c5ceb` | Eligibility flips: unsupported Final Sale exclusion when the source has none. |
| Holdout | `1962905e` → `a8561ac3` | Duration only: 24 days → 24 hours. |

## Reproduction and extension

Use the exact UTF-8 JSON at `eval/data/policy-cases.json`. The comparison report records a hash of the serialized selected rows, corpus IDs/split, baseline hash, rubric version and exact questions, SDK and model versions, and decision thresholds. Record the command, Git revision and date alongside archived outputs; the offline report is date-free so it is reproducible. Preserve genuine live outputs separately from the key. A new model or threshold may change results; a frozen corpus does not make inference deterministic. To audit duration, compare the actual Russian duration to `expected.number` / `expected.unit` rather than assuming a semantic pass covers the number.

To add cases, start from a new plausible English source, assign the whole source family to one split, write a natural faithful Russian version, and make the smallest credible edit that changes only the intended proposition. Use an opaque new ID for each row. Keep source, revision, and `expected` identical across candidates in that family; vary only the note in a note-only control. Write the rationale and labels independently of model output, inspect both texts for incidental defects, and add the pair to the coordinator key. Check unique IDs, required fields, no source or near-duplicate leaking across splits, and the expected isolated label or duration change. Preserve frozen versions and document real corrections rather than silently rewriting past reference results.

The cases are deliberately close and correlated, especially the four-row note control. Twenty authored rows do not estimate real-world error rates, probability calibration, reviewer agreement, or production readiness. This is a diagnostic for selected failure patterns, **not a release gate** or a substitute for review and approval by a bilingual reviewer.
