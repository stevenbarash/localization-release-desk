import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import packageManifest from "../package.json" with { type: "json" };
import { evaluateTranslation } from "./evaluation.js";
import { buildReviewPacket, DIMENSIONS, FIXTURE_PATH, judgeInputId, loadPolicyCases, reviewId, RUBRIC, RUBRIC_VERSION, sha256, SPLITS } from "./policy-cases.mjs";

export const MODEL = "jev-1.14.0";
export const THRESHOLDS = { flagAtOrBelow: 0.3, passAtOrAbove: 0.7, status: "provisional" };
const BASELINE_CHECKS = { timing: "timing", eligibility: "exclusion" };
const BASELINE_URL = new URL("./evaluation.js", import.meta.url);
const outcomes = ["match", "missed_defect", "false_flag", "abstain", "not_assessed"];
const unassessed = (reason) => ({ status: "not_assessed", reason });
const decided = ({ status }) => status === "pass" || status === "flag";

function baselineDecision(dimension, checks) {
  const check = BASELINE_CHECKS[dimension];
  if (!check) return unassessed("baseline_does_not_check_dimension");
  if (!checks) return unassessed("output_schema_invalid");
  const { status, reason } = checks[check];
  return { status: { pass: "pass", fail: "flag", human_review: "abstain", not_applicable: "not_assessed" }[status], reason };
}

function againstLabel(decision, label) {
  const { status } = decision;
  const outcome = !decided(decision) ? status
    : status === "pass" ? (label ? "match" : "missed_defect")
      : (label ? "false_flag" : "match");
  return { ...decision, outcome };
}

function summarize(rows, dimension, method) {
  const counts = Object.fromEntries(outcomes.map((outcome) => [outcome, 0]));
  const labels = { pass: 0, defect: 0 };
  const decidedLabels = { pass: 0, defect: 0 };
  for (const row of rows) {
    const result = row.semantics[dimension];
    const label = result.label ? "pass" : "defect";
    labels[label]++;
    if (decided(result[method])) decidedLabels[label]++;
    counts[result[method].outcome]++;
  }
  return {
    eligible: rows.length,
    assessed: rows.length - counts.not_assessed,
    decided: decidedLabels.pass + decidedLabels.defect,
    labels,
    decidedLabels,
    ...counts,
  };
}

function pairOutcome(results) {
  if (results.some((outcome) => outcome === "missed_defect" || outcome === "false_flag" || outcome === "mismatch")) return "mismatch";
  if (results.includes("not_assessed")) return "not_assessed";
  if (results.includes("abstain")) return "abstain";
  return "match";
}

function contrastPairs(fixtures, rows) {
  const families = new Map();
  const pairs = [];
  for (const [index, current] of fixtures.entries()) {
    const family = families.get(current.family) ?? [];
    for (const previousIndex of family) {
      const previous = fixtures[previousIndex];
      const sameRussian = previous.russian === current.russian;
      const sameNote = previous.reviewerNote === current.reviewerNote;
      if (sameRussian === sameNote) continue; // Skip identical rows and diagonal note × text pairs.
      const before = rows[previousIndex];
      const after = rows[index];
      const changedLabels = DIMENSIONS.filter((dimension) => before.semantics[dimension].label !== after.semantics[dimension].label);
      const dimensions = Object.fromEntries(DIMENSIONS.map((dimension) => [
        dimension, Object.fromEntries(["baseline", "jev"].map((method) => [
          method, pairOutcome([before.semantics[dimension][method].outcome, after.semantics[dimension][method].outcome]),
        ])),
      ]));
      pairs.push({
        family: current.family,
        ids: [before.id, after.id],
        kind: sameRussian ? "note_only" : "translation",
        changedLabels,
        numberStatuses: [before.hardChecks.number.status, after.hardChecks.number.status],
        dimensions,
        semanticOutcome: Object.fromEntries(["baseline", "jev"].map((method) => {
          return [method, pairOutcome(DIMENSIONS.map((dimension) => dimensions[dimension][method]))];
        })),
      });
    }
    family.push(index);
    families.set(current.family, family);
  }
  return pairs;
}

export async function runComparison(cases, { split = "development", live = null } = {}) {
  const selected = cases.filter((row) => row.split === split);
  if (selected.length === 0) throw new Error(`No policy fixtures in the ${split} split.`);
  const baselineSha256 = sha256(await readFile(BASELINE_URL));
  const rows = [];
  const inputs = new Map();
  const requests = { limit: live?.maxRequests ?? 0, attempted: 0, responsesWithUsage: 0, inputTokens: null, outputTokens: null, costUsd: null };
  let firstFailure = null;
  for (const fixture of selected) {
    const baseline = evaluateTranslation(fixture, fixture);
    const inputId = judgeInputId(fixture);
    const prior = inputs.get(inputId);
    const input = prior ?? { firstId: fixture.id, result: null, row: null };
    if (!prior) inputs.set(inputId, input);
    let reason = null;
    let response = null;
    let reusedFrom = null;
    if (!live) reason = "live_judge_not_requested";
    else if (!live.judge) reason = "missing_api_key";
    else if (!fixture.russian.trim()) reason = "russian_text_missing";
    else if (input.result) {
      ({ response, reason, id: reusedFrom } = input.result);
    } else if (firstFailure) reason = "stopped_after_judge_failure";
    else if (requests.attempted === requests.limit) reason = "request_budget_exhausted";
    else {
      requests.attempted++;
      response = await live.judge({ source: fixture.source, russian: fixture.russian });
      if (response.tokens) {
        requests.responsesWithUsage++;
        requests.inputTokens = (requests.inputTokens ?? 0) + response.tokens.inputTokens;
        requests.outputTokens = (requests.outputTokens ?? 0) + response.tokens.outputTokens;
      }
      if (response.issue) {
        reason = response.issue;
        firstFailure = { id: fixture.id, reason, httpStatus: response.httpStatus ?? null };
      }
      input.result = { response, reason, id: fixture.id };
    }

    const disagreements = [];
    const semantics = Object.fromEntries(DIMENSIONS.map((dimension) => {
      const label = fixture.labels[dimension];
      const rule = baselineDecision(dimension, baseline.checks);
      const jev = response?.dimensions?.[dimension] ?? unassessed(reason);
      if (rule.status !== "not_assessed" && jev.status !== "not_assessed" && rule.status !== jev.status) {
        disagreements.push(dimension);
      }
      return [dimension, { label, baseline: againstLabel(rule, label), jev: againstLabel(jev, label) }];
    }));
    const row = {
      id: fixture.id,
      family: fixture.family,
      revision: fixture.revision,
      reviewId: reviewId(fixture),
      sameInputAs: prior?.firstId ?? null,
      hardChecks: { schema: baseline.schema, number: baseline.checks?.number ?? unassessed("output_schema_invalid") },
      judge: {
        attempted: response !== null && reusedFrom === null,
        reusedFrom,
        reason,
        observedModel: response?.observedModel ?? null,
        tokens: reusedFrom === null ? response?.tokens ?? null : null,
      },
      semantics,
      disagreements,
      rationale: fixture.rationale,
    };
    rows.push(row);
    if (!input.row || (!input.row.hardChecks.schema.valid && baseline.schema.valid)) input.row = row;
  }
  const uniqueRows = Array.from(inputs.values(), ({ row }) => row);

  const dimensions = Object.fromEntries(DIMENSIONS.map((dimension) => {
    const paired = { bothDecided: 0, decisionConflicts: 0, statusDisagreements: 0 };
    for (const row of uniqueRows) {
      const { baseline, jev } = row.semantics[dimension];
      if (row.disagreements.includes(dimension)) paired.statusDisagreements++;
      if (decided(baseline) && decided(jev)) {
        paired.bothDecided++;
        if (baseline.status !== jev.status) paired.decisionConflicts++;
      }
    }
    return [dimension, { baseline: summarize(uniqueRows, dimension, "baseline"), jev: summarize(uniqueRows, dimension, "jev"), paired }];
  }));
  const judgeStatus = !live ? "not_requested" : !live.judge ? "missing_api_key" : firstFailure ? "failed"
    : rows.some((row) => row.judge.reason === "request_budget_exhausted") ? "budget_exhausted" : "completed";
  const number = { pass: 0, fail: 0, human_review: 0, not_assessed: 0 };
  let schemaFailures = 0;
  for (const row of rows) {
    if (!row.hardChecks.schema.valid) schemaFailures++;
    number[row.hardChecks.number.status]++;
  }
  return {
    reportVersion: 1,
    split,
    fixtures: { path: FIXTURE_PATH, version: "policy-cases-v1", selectedSha256: sha256(JSON.stringify(selected)), labelStatus: "provisional_fixture_author" },
    baseline: { path: "eval/evaluation.js", sha256: baselineSha256 },
    rubric: { version: RUBRIC_VERSION, sha256: sha256(JSON.stringify(RUBRIC)), questions: RUBRIC },
    jev: { sdk: "@typesafe-ai/sdk", sdkVersion: packageManifest.devDependencies["@typesafe-ai/sdk"], model: MODEL, thresholds: THRESHOLDS, status: judgeStatus, firstFailure, requests },
    humanSignoff: "not_assessed",
    summary: { cases: rows.length, uniqueInputs: inputs.size, duplicateCases: rows.length - inputs.size, schemaFailures, number, dimensions },
    contrasts: contrastPairs(selected, rows),
    cases: rows,
  };
}

const HELP = `Usage:
  pnpm eval:compare [--split development|holdout] [--review-packet PATH]
  pnpm eval:jev --max-requests N [--split development|holdout] [--review-packet PATH]

The default split is development. eval:compare never calls a model.
Only run eval:jev after approving potentially billable TypeSafe calls and setting
TYPESAFE_API_KEY. --max-requests limits attempts to N (one batch of three questions
per unique source/Russian pair, no retries). Live results do not provide signoff.
--review-packet creates a new, separate blinded JSON file; it will not overwrite one.`;

async function main() {
  const { values } = parseArgs({
    options: {
      split: { type: "string", default: "development" },
      "review-packet": { type: "string" },
      "max-requests": { type: "string" },
      jev: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(HELP);
    return;
  }
  const { split, jev, "max-requests": requestLimit, "review-packet": packetPath } = values;
  if (!SPLITS.includes(split)) throw new Error("--split must be development or holdout.");
  const maxRequests = Number(requestLimit);
  if (jev && (!/^[1-9]\d*$/u.test(requestLimit ?? "") || !Number.isSafeInteger(maxRequests))) {
    throw new Error("eval:jev requires an explicit positive integer --max-requests budget before any billable calls.");
  }
  if (!jev && requestLimit !== undefined) throw new Error("--max-requests is only for eval:jev.");

  const cases = await loadPolicyCases();
  const selected = cases.filter((row) => row.split === split);
  if (selected.length === 0) throw new Error(`No policy fixtures in the ${split} split.`);
  if (packetPath !== undefined) {
    await writeFile(packetPath, `${JSON.stringify(buildReviewPacket(selected), null, 2)}\n`, { flag: "wx" });
  }

  let live = null;
  if (jev) {
    live = { maxRequests };
    const apiKey = process.env.TYPESAFE_API_KEY?.trim();
    if (apiKey) {
      const { createJevJudge } = await import("./jev.mjs");
      live.judge = createJevJudge({ apiKey, model: MODEL, thresholds: THRESHOLDS });
    }
  }
  const report = await runComparison(cases, { split, live });
  console.log(JSON.stringify(report, null, 2));
  if (report.jev.status === "missing_api_key") {
    console.error("Jev not assessed: TYPESAFE_API_KEY is not set. No requests attempted.");
    process.exitCode = 1;
  } else if (report.jev.status === "failed") {
    const { id, reason, httpStatus } = report.jev.firstFailure;
    console.error(`Jev stopped without retrying at ${id}: ${reason}${httpStatus === null ? "" : ` (HTTP ${httpStatus})`}.`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((error) => {
    console.error(`Policy eval: ${error.message}`);
    process.exitCode = 2;
  });
}
