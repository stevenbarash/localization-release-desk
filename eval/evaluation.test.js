import test from "node:test";
import assert from "node:assert/strict";
import { evaluateTranslation, FIXTURES, validateOutputSchema } from "./evaluation.js";
import { runLiveEvaluation } from "./live.mjs";

const output = (russian) => ({ russian, reviewerNote: "Check timing anchor and exclusion." });
const timingFixtures = FIXTURES.filter((fixture) => fixture.expected.timing);
const exclusionFixture = FIXTURES.find((fixture) => fixture.id === "final-sale-exclusion");

test("three positive fixed fixtures pass their applicable advisory gates", () => {
  const positives = FIXTURES.filter((fixture) => !fixture.intentionallyWrong);
  assert.equal(positives.length, 3);
  for (const fixture of positives) {
    const result = evaluateTranslation(fixture, output(fixture.translation));
    assert.equal(result.overall, "advisory_pass_needs_human_signoff", fixture.id);
    for (const check of Object.values(result.checks)) assert.ok(["pass", "not_applicable"].includes(check.status), fixture.id);
  }
});

test("wrong timing is a separate schema-valid negative control", () => {
  const wrong = FIXTURES.find((fixture) => fixture.intentionallyWrong);
  assert.equal(validateOutputSchema(output(wrong.translation)).valid, true);
  const result = evaluateTranslation(wrong, output(wrong.translation));
  assert.equal(result.checks.timing.status, "fail");
  assert.equal(result.checks.number.status, "pass");
  assert.equal(result.checks.exclusion.status, "pass");
  assert.equal(result.overall, "clear_fail");
});

test("number, timing, and exclusion are assessed independently", () => {
  const fixture = FIXTURES.find((candidate) => candidate.id === "purchase-anchor");
  const result = evaluateTranslation(fixture, output("Верните товар в течение 10 дней со дня покупки. Товары Final Sale возврату не подлежат."));
  assert.equal(result.checks.number.status, "fail");
  assert.equal(result.checks.timing.status, "pass");
  assert.equal(result.checks.exclusion.status, "pass");
});

test("Final Sale positive assertion is a clear exclusion mismatch", () => {
  const result = evaluateTranslation(exclusionFixture, output("Вы можете вернуть товар в течение 14 дней со дня покупки. Товары Final Sale можно вернуть."));
  assert.equal(result.checks.exclusion.status, "fail");
  assert.equal(result.checks.number.status, "pass");
  assert.equal(result.checks.timing.status, "pass");
});

test("discounted goods are not assumed to be Final Sale", () => {
  const result = evaluateTranslation(exclusionFixture, output("Товары со скидкой возврату не подлежат."));
  assert.equal(result.checks.exclusion.status, "human_review");
});
test("an unrelated negation cannot satisfy the Final Sale exclusion", () => {
  const result = evaluateTranslation(exclusionFixture, output("Вы можете вернуть товар в течение 14 дней со дня покупки. Товары Final Sale можно вернуть. Другие товары не подлежат возврату."));
  assert.equal(result.checks.exclusion.status, "fail");
  assert.equal(result.checks.number.status, "pass");
  assert.equal(result.checks.timing.status, "pass");
});

test("order vocabulary alone is not classified as purchase timing", () => {
  const fixture = timingFixtures[1];
  const result = evaluateTranslation(fixture, output("Верните товар в течение 14 дней после оформления заказа. Товары Final Sale возврату не подлежат."));
  assert.equal(result.checks.timing.status, "human_review");
});

test("hours instead of days are checked against paired units despite 'со дня'", () => {
  const fixture = FIXTURES.find((candidate) => candidate.id === "purchase-anchor");
  const result = evaluateTranslation(fixture, output("Верните товар в течение 14 часов со дня покупки. Товары Final Sale возврату не подлежат."));
  assert.equal(result.checks.number.status, "fail");
  assert.equal(result.checks.timing.status, "pass");
});

test("unrecognized idiomatic timing asks for review, not a definite error", () => {
  const fixture = timingFixtures[1];
  const result = evaluateTranslation(fixture, output("Верните товар в течение 14 дней с момента оплаты. Товары Final Sale возврату не подлежат."));
  assert.equal(result.checks.timing.status, "human_review");
  assert.equal(result.overall, "human_review");
});

test("recognized idiomatic variants pass applicable checks", () => {
  const fixture = timingFixtures[0];
  for (const phrase of fixture.alternatives) {
    const result = evaluateTranslation(fixture, output(`Можно вернуть товар ${phrase}. Товары Final Sale не подлежат возврату.`));
    assert.equal(result.checks.timing.status, "pass", phrase);
    assert.equal(result.checks.number.status, "pass", phrase);
    assert.equal(result.checks.exclusion.status, "pass", phrase);
  }
});

test("schema-invalid output is a clear fail separate from semantics", () => {
  const result = evaluateTranslation(timingFixtures[0], { russian: "", reviewerNote: "" });
  assert.equal(result.schema.valid, false);
  assert.equal(result.overall, "clear_fail");
  assert.equal(result.checks, null);
});

test("live runner calls only positive fixtures and emits canned negative control", async () => {
  const calls = [];
  const report = await runLiveEvaluation(async (source) => {
    calls.push(source);
    const fixture = FIXTURES.find((candidate) => candidate.revision === source.revision && !candidate.intentionallyWrong);
    return { russian: fixture.translation, reviewerNote: "Synthetic reviewer note.", modelId: "synthetic-test-model", durationMs: 12, generationId: `gen-${source.revision}` };
  });
  assert.deepEqual(calls.map((snapshot) => snapshot.english),
    FIXTURES.filter((fixture) => !fixture.intentionallyWrong).map((fixture) => fixture.source));
  assert.equal(report.results.length, 4);
  const negative = report.results.find((row) => row.label === "negative_control_expected_fail");
  assert.equal(negative.advisoryOutcome, "clear_fail");
  assert.equal(negative.modelId, null);
  assert.equal(negative.generationId, null);
  assert.ok(report.results.filter((row) => row.label === "fixed_positive_fixture").every((row) => row.advisoryOutcome === "advisory_pass_needs_human_signoff"));
  assert.ok(report.results.every((row) => row.bilingualSignoff === "pending" && row.costUsd === null));
  assert.deepEqual(report.results.filter((row) => row.label === "fixed_positive_fixture").map((row) => row.generationId), ["gen-1", "gen-2", "gen-3"]);
});
