import { noul, TypeSafeClient } from "@typesafe-ai/sdk";
import { DIMENSIONS, RUBRIC } from "./policy-cases.mjs";

const questions = Object.fromEntries(DIMENSIONS.map((dimension) => {
  const { instructions, true: yes, false: no } = RUBRIC[dimension];
  return [dimension, noul(instructions, { true: yes, false: no })];
}));

export function createJevJudge({ apiKey, model, thresholds, fetch }) {
  const client = new TypeSafeClient({
    apiKey,
    baseURL: "https://api.typesafe.ai",
    retry: { maxRetries: 0 },
    timeout: 10_000,
    logLevel: "off",
    fetch,
  });

  return async ({ source, russian }) => {
    let response;
    try {
      response = await client.systemOne({ model, state: { source, russian }, questions });
    } catch (error) {
      // Do not report provider text, request data, or headers. A failed attempt
      // can still have incurred provider charges; do not transparently retry it.
      return {
        issue: "judge_request_failed",
        httpStatus: Number.isInteger(error?.status) ? error.status : null,
      };
    }

    const usage = response?.usage;
    const tokens = [usage?.input_tokens, usage?.output_tokens].every((n) => Number.isSafeInteger(n) && n >= 0)
      ? { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens }
      : null;
    const observedModel = typeof response?.model === "string" ? response.model : null;
    const dimensions = {};
    let issue = null;
    if (observedModel !== model) {
      issue = observedModel === null ? "judge_response_invalid" : "judge_model_mismatch";
    } else {
      for (const dimension of DIMENSIONS) {
        const answer = response.answers?.[dimension];
        const pYes = answer?.noul;
        if (answer?.type !== "noul" || !Number.isFinite(pYes) || pYes < 0 || pYes > 1) {
          issue = "judge_response_invalid";
          continue;
        }
        dimensions[dimension] = {
          status: pYes >= thresholds.passAtOrAbove ? "pass" : pYes <= thresholds.flagAtOrBelow ? "flag" : "abstain",
          pYes,
        };
      }
    }
    return { observedModel, tokens, dimensions, issue };
  };
}
