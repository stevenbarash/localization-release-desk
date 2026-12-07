import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { MODEL, runComparison, THRESHOLDS } from "./compare.mjs";
import { createJevJudge } from "./jev.mjs";
import { loadPolicyCases } from "./policy-cases.mjs";

const cases = await loadPolicyCases();
const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("./compare.mjs", import.meta.url)), ...args], {
  env: { ...process.env, TYPESAFE_API_KEY: "" },
  encoding: "utf8",
  timeout: 3_000,
});
const findCase = (report, id) => report.cases.find((row) => row.id === id);
const judge = (fetch) => createJevJudge({ apiKey: "local-test-only", model: MODEL, thresholds: THRESHOLDS, fetch });

function sdkResponse(timing, eligibility, condition) {
  return Response.json({
    model: MODEL,
    answers: {
      timing: { type: "noul", noul: timing },
      eligibility: { type: "noul", noul: eligibility },
      noAddedCondition: { type: "noul", noul: condition },
    },
    usage: { input_tokens: 100, output_tokens: 20 },
  });
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "eval-comparison-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("default CLI emits the deterministic development comparison and never assesses Jev", async () => {
  const result = cli();
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report, await runComparison(cases.filter(({ split }) => split === "development")));
  assert.equal(report.split, "development");
  assert.equal(report.jev.status, "not_requested");
  assert.equal(report.jev.requests.attempted, 0);
  assert.equal(report.summary.cases, 10);
  assert.equal(report.summary.uniqueInputs, 8);
  assert.equal(report.summary.dimensions.timing.jev.not_assessed, 8);
  assert.equal(report.humanSignoff, "not_assessed");

  const wrongAnchor = findCase(report, "c4a2968c");
  assert.equal(wrongAnchor.hardChecks.number.status, "pass");
  assert.equal(wrongAnchor.semantics.timing.baseline.status, "flag");
  const misleadingNote = findCase(report, "35897a42");
  assert.equal(misleadingNote.sameInputAs, wrongAnchor.id);
  assert.deepEqual(misleadingNote.semantics, wrongAnchor.semantics);
  assert.equal(report.summary.dimensions.timing.baseline.labels.defect, 1);

  const extraCondition = findCase(report, "c1b4e545");
  assert.equal(extraCondition.semantics.noAddedCondition.label, false);
  assert.equal(extraCondition.semantics.noAddedCondition.baseline.status, "not_assessed");
  assert.equal(extraCondition.semantics.eligibility.label, true);
  assert.equal(report.contrasts.filter((pair) => pair.kind === "note_only").length, 2);

  const wrongDuration = findCase(report, "5cecf089");
  assert.equal(wrongDuration.hardChecks.number.status, "fail");
  assert.ok(Object.values(wrongDuration.semantics).every(({ label }) => label));
});

test("holdout CLI packet is separate, blinded and cannot overwrite another file", async (t) => {
  const packetPath = join(await tempDir(t), "review.json");
  const result = cli("--split", "holdout", "--review-packet", packetPath);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const packet = JSON.parse(await readFile(packetPath, "utf8"));
  const holdout = cases.filter(({ split }) => split === "holdout");
  assert.deepEqual(report.cases.map(({ id }) => id), holdout.map(({ id }) => id));
  assert.deepEqual(Object.keys(packet).sort(), ["cases", "instructions", "rubricVersion"]);
  assert.deepEqual(new Set(packet.cases.map(({ reviewId }) => reviewId)), new Set(report.cases.map(({ reviewId }) => reviewId)));
  for (const entry of packet.cases) {
    assert.deepEqual(Object.keys(entry).sort(), ["reviewId", "russian", "source"]);
    const original = holdout.find(({ id }) => id === report.cases.find(({ reviewId }) => reviewId === entry.reviewId).id);
    assert.deepEqual([entry.source, entry.russian], [original.source, original.russian]);
    assert.notEqual(entry.reviewId, original.id);
  }
  assert.notDeepEqual(packet.cases.map(({ reviewId }) => reviewId), report.cases.map(({ reviewId }) => reviewId));
  assert.equal(findCase(report, "a8561ac3").hardChecks.number.status, "fail");
  const unsupportedException = findCase(report, "a14c5ceb");
  assert.equal(unsupportedException.semantics.eligibility.label, false);
  assert.equal(unsupportedException.semantics.noAddedCondition.label, true);
  const supportedCondition = findCase(report, "31a77954");
  assert.equal(supportedCondition.semantics.noAddedCondition.label, true);
  assert.equal(findCase(report, "8def787d").semantics.noAddedCondition.label, false);
  assert.equal(cli("--review-packet", packetPath).status, 2);
});

test("live CLI fails closed when budget, split or API credentials are missing or invalid", () => {
  for (const args of [["--jev"], ["--jev", "--max-requests", "0"], ["--split", "all"], ["--max-requests", "1"]]) {
    const result = cli(...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--max-requests|--split/);
    assert.equal(result.stdout, "");
  }
  const noKey = cli("--jev", "--max-requests", "2");
  assert.equal(noKey.status, 1, noKey.stderr);
  assert.match(noKey.stderr, /TYPESAFE_API_KEY is not set/);
  const report = JSON.parse(noKey.stdout);
  assert.equal(report.jev.status, "missing_api_key");
  assert.equal(report.jev.requests.attempted, 0);
  assert.equal(report.summary.dimensions.eligibility.jev.not_assessed, 8);
  assert.equal(report.summary.dimensions.eligibility.jev.abstain, 0);
});

test("real SDK batches three blinded questions, reuses note controls, and separates metrics", async () => {
  const payloads = [];
  const report = await runComparison(cases, {
    live: { maxRequests: 2, judge: judge(async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.url, "https://api.typesafe.ai/v1/systemone");
      const bytes = Buffer.from(await request.arrayBuffer());
      const payload = JSON.parse(request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes);
      payloads.push(payload);
      return payloads.length === 1 ? sdkResponse(0.3, 0.5, 0.7) : sdkResponse(0.7, 0.9, 0.9);
    }) },
  });
  assert.equal(payloads.length, 2);
  for (const [index, payload] of payloads.entries()) {
    assert.equal(payload.model, MODEL);
    assert.deepEqual(payload.state, { source: cases[index].source, russian: cases[index].russian });
    assert.deepEqual(Object.keys(payload.questions).sort(), ["eligibility", "noAddedCondition", "timing"]);
    assert.ok(Object.values(payload.questions).every(({ type }) => type === "noul"));
  }
  assert.equal(report.jev.status, "budget_exhausted");
  assert.deepEqual(report.jev.requests, {
    limit: 2, attempted: 2, responsesWithUsage: 2, inputTokens: 200, outputTokens: 40, costUsd: null,
  });
  const faithful = findCase(report, "d652f1f5");
  const wrong = findCase(report, "c4a2968c");
  const duplicate = findCase(report, "35897a42");
  assert.equal(duplicate.judge.reusedFrom, wrong.id);
  assert.equal(duplicate.judge.attempted, false);
  assert.equal(duplicate.judge.tokens, null);
  assert.equal(duplicate.semantics.timing.jev.pYes, 0.7);
  assert.deepEqual(duplicate.semantics, wrong.semantics);
  assert.deepEqual(faithful.disagreements, ["timing", "eligibility"]);
  assert.deepEqual(wrong.disagreements, ["timing"]);
  const { timing, eligibility, noAddedCondition } = report.summary.dimensions;
  assert.equal(timing.jev.missed_defect, 1);
  assert.equal(timing.jev.false_flag, 1);
  assert.deepEqual(timing.jev.decidedLabels, { pass: 1, defect: 1 });
  assert.deepEqual(timing.paired, { bothDecided: 2, decisionConflicts: 2, statusDisagreements: 2 });
  assert.equal(eligibility.jev.abstain, 1);
  assert.equal(eligibility.jev.not_assessed, 6);
  assert.equal(noAddedCondition.jev.match, 2);
  assert.ok(report.contrasts.filter(({ kind }) => kind === "note_only").every(({ semanticOutcome }) => semanticOutcome.jev === "mismatch"));
});

test("development live selection never sends holdout, even with spare request budget", async () => {
  const states = [];
  const report = await runComparison(cases, {
    live: { maxRequests: 20, judge: judge(async (input, init) => {
      const request = new Request(input, init);
      const bytes = Buffer.from(await request.arrayBuffer());
      const { state } = JSON.parse(request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes);
      states.push(JSON.stringify(state));
      return sdkResponse(0.9, 0.9, 0.9);
    }) },
  });
  const development = cases.filter(({ split }) => split === "development").map(({ source, russian }) => JSON.stringify({ source, russian }));
  assert.deepEqual(states, [...new Set(development)]);
  assert.equal(report.jev.status, "completed");
});

test("SDK service errors stop new requests, never retry or count as semantic decisions", async () => {
  let calls = 0;
  const report = await runComparison(cases, {
    split: "holdout",
    live: { maxRequests: 10, judge: judge(async () => {
      calls++;
      return Response.json({ error: "PRIVATE_PROVIDER_DETAIL" }, { status: 429, headers: { "retry-after": "0" } });
    }) },
  });
  assert.equal(calls, 1);
  assert.equal(report.jev.status, "failed");
  assert.deepEqual(report.jev.firstFailure, { id: "e09d0c5a", reason: "judge_request_failed", httpStatus: 429 });
  assert.equal(report.cases[1].judge.reason, "stopped_after_judge_failure");
  assert.equal(report.summary.dimensions.timing.jev.assessed, 0);
  assert.equal(report.summary.dimensions.timing.jev.not_assessed, 10);
  assert.equal(report.jev.requests.inputTokens, null);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_PROVIDER_DETAIL/);
});

test("invalid Noul answer is not assessed; valid dimensions remain available", async () => {
  const report = await runComparison(cases, {
    live: { maxRequests: 8, judge: judge(async () => sdkResponse(0.9, 1.1, 0.8)) },
  });
  assert.equal(report.jev.firstFailure.reason, "judge_response_invalid");
  assert.equal(report.jev.requests.attempted, 1);
  assert.equal(report.cases[0].semantics.timing.jev.status, "pass");
  assert.equal(report.cases[0].semantics.eligibility.jev.status, "not_assessed");
  assert.equal(report.cases[1].judge.reason, "stopped_after_judge_failure");
  assert.equal(report.cases[2].judge.reusedFrom, report.cases[0].id);
});

test("fixture loader reports duplicate IDs, bad fields, conflicting duplicate labels and split leakage", async (t) => {
  const file = join(await tempDir(t), "invalid.json");
  const first = cases[0];
  for (const [rows, expected] of [
    [[first, first], /row 2.*duplicate ID/],
    [[{ ...first, expected: { ...first.expected, unit: "hours" } }], /expected\.unit must be days/],
    [[{ ...first, labels: { ...first.labels, timing: null } }], /labels\.timing must be a boolean/],
    [[first, { ...first, id: "bad-label", labels: { ...first.labels, timing: false } }], /labels must agree/],
    [[first, { ...first, id: "bad-split", split: "holdout" }], /family must not occur in both/],
    [[first, { ...first, id: "bad-source", family: "new-family", split: "holdout" }], /source must not occur in both/],
  ]) {
    await writeFile(file, JSON.stringify(rows));
    await assert.rejects(loadPolicyCases(file), expected);
  }
  await writeFile(file, "not JSON");
  await assert.rejects(loadPolicyCases(file), /Cannot read policy fixtures/);
});

test("bad draft schema does not become a wrong number or a semantic defect", async () => {
  const report = await runComparison([{ ...cases[0], russian: "" }], {
    live: { maxRequests: 1, judge: judge(async () => assert.fail("must not send invalid draft")) },
  });
  assert.equal(report.summary.schemaFailures, 1);
  assert.equal(report.summary.number.not_assessed, 1);
  assert.equal(report.summary.dimensions.timing.baseline.not_assessed, 1);
  assert.equal(report.summary.dimensions.timing.jev.not_assessed, 1);
});
