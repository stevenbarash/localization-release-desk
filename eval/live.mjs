#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { evaluateTranslation, FIXTURES, validateOutputSchema } from "./evaluation.js";

export async function runLiveEvaluation(generateTranslation, fixtures = FIXTURES) {
  const results = [];
  for (const fixture of fixtures) {
    const source = {
      revision: fixture.revision,
      english: fixture.source,
      anchor: fixture.expected.timing,
      days: fixture.expected.number,
      exclusion: fixture.expected.exclusion ? "Final Sale" : "No exclusions.",
    };
    let translation;
    let label;
    if (fixture.intentionallyWrong) {
      translation = { russian: fixture.translation, reviewerNote: "Canned negative control; deliberately wrong timing.", modelId: null };
      label = "negative_control_expected_fail";
    } else {
      translation = await generateTranslation(source);
      label = "fixed_positive_fixture";
    }
    const durationMs = translation.durationMs ?? null;
    const output = { russian: translation.russian, reviewerNote: translation.reviewerNote };
    const schema = validateOutputSchema(output);
    const evaluation = schema.valid
      ? evaluateTranslation(fixture, output)
      : { checks: null, overall: "clear_fail" };
    results.push({
      fixtureId: fixture.id,
      label,
      sourceRevision: source.revision,
      modelId: translation.modelId ?? null,
      durationMs,
      generationId: translation.generationId ?? null,
      russian: translation.russian,
      reviewerNote: translation.reviewerNote,
      schema,
      checks: evaluation.checks,
      advisoryOutcome: evaluation.overall,
      bilingualSignoff: "pending",
      costUsd: null,
      costStatus: "unknown_without_gateway_cost_evidence",
    });
  }
  return { mode: "opt_in_live_translation_eval", signoffStatus: "pending_bilingual_human_review", results };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.env.RUN_LIVE_EVAL !== "1") {
    console.error("Live evaluation is opt-in. Set RUN_LIVE_EVAL=1 to make model calls.");
    process.exitCode = 2;
  } else {
    const { classifyGenerationFailure, generateTranslation } = await import("../lib/translation.ts");
    try {
      const report = await runLiveEvaluation(generateTranslation);
      console.log(JSON.stringify(report, null, 2));
    } catch (error) {
      console.error("Live evaluation failed", classifyGenerationFailure(error));
      process.exitCode = 1;
    }
  }
}
