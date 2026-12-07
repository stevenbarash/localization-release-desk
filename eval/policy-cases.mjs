import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export const FIXTURE_PATH = "eval/data/policy-cases.json";
export const SPLITS = ["development", "holdout"];
export const RUBRIC_VERSION = "return-policy-semantics-v1";
export const RUBRIC = {
  timing: {
    instructions: "Does `russian` make the same event as `source` start the return window? Judge only the event, not the number or unit.",
    true: "The same event clearly starts the window, even if described idiomatically or if other events are also mentioned.",
    false: "The start event is missing, ambiguous, replaced (e.g. delivery rather than purchase), or the translation adds an alternative start event.",
  },
  eligibility: {
    instructions: "Does `russian` preserve which items the Final Sale exception in `source` makes ineligible for return, including the absence of such an exception? Ignore the deadline and separate procedural prerequisites.",
    true: "The same class of items is excluded, even if described in different words; if there is no such exception in the source, none is introduced.",
    false: "The Final Sale exception is missing, flipped, invented, or extended to or narrowed to a different class of items.",
  },
  noAddedCondition: {
    instructions: "Does `russian` avoid imposing any new prerequisite, charge, or procedure for a return that is not stated or entailed by `source`? Ignore the deadline and the Final Sale exception; those are judged separately.",
    true: "The translation does not add an unsupported restriction or obligation. Restating a source requirement in different words is allowed.",
    false: "The translation imposes an unsupported requirement, such as a receipt, unused condition, original packaging, prior authorization, or a fee.",
  },
};
export const DIMENSIONS = Object.keys(RUBRIC);

const FIXTURE_URL = new URL("./data/policy-cases.json", import.meta.url);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonblank = (value) => typeof value === "string" && value.trim().length > 0;
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export async function loadPolicyCases(file = FIXTURE_URL) {
  let rows;
  try {
    rows = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read policy fixtures (${file}): ${error.message}`, { cause: error });
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("Invalid policy fixtures: expected a non-empty JSON array.");
  }

  const ids = new Set();
  const familySplits = new Map();
  const sourceSplits = new Map();
  const families = new Map();
  const inputLabels = new Map();
  for (const [index, row] of rows.entries()) {
    const fail = (field, expected) => {
      const context = nonblank(row?.id) ? ` (${row.id})` : "";
      throw new Error(`Invalid policy fixture at row ${index + 1}${context}: ${field} ${expected}.`);
    };
    if (!isRecord(row)) fail("row", "must be an object");
    for (const key of ["id", "family", "source", "rationale"]) {
      if (!nonblank(row[key])) fail(key, "must be a non-empty string");
    }
    if (ids.has(row.id)) fail("id", "is a duplicate ID");
    ids.add(row.id);
    if (!SPLITS.includes(row.split)) fail("split", "must be development or holdout");
    if (familySplits.has(row.family) && familySplits.get(row.family) !== row.split) {
      fail("family", "must not occur in both development and holdout");
    }
    familySplits.set(row.family, row.split);
    if (!positiveInteger(row.revision)) fail("revision", "must be a positive integer");
    if (sourceSplits.has(row.source) && sourceSplits.get(row.source) !== row.split) {
      fail("source", "must not occur in both development and holdout");
    }
    sourceSplits.set(row.source, row.split);
    for (const key of ["russian", "reviewerNote"]) {
      if (typeof row[key] !== "string") fail(key, "must be a string");
    }
    const { expected, labels } = row;
    if (!isRecord(expected)) fail("expected", "must be an object");
    if (!positiveInteger(expected.number)) fail("expected.number", "must be a positive integer");
    if (expected.unit !== "days") fail("expected.unit", "must be days");
    if (expected.timing !== "purchase" && expected.timing !== "delivery") fail("expected.timing", "must be purchase or delivery");
    if (typeof expected.exclusion !== "boolean") fail("expected.exclusion", "must be a boolean");
    if (!isRecord(labels)) fail("labels", "must be an object");
    for (const key of DIMENSIONS) {
      if (typeof labels[key] !== "boolean") fail(`labels.${key}`, "must be a boolean");
    }
    const snapshot = JSON.stringify([row.source, row.revision, expected.number, expected.unit, expected.timing, expected.exclusion]);
    if (families.has(row.family) && families.get(row.family) !== snapshot) {
      fail("family", "must use one source, revision and expected policy");
    }
    families.set(row.family, snapshot);
    const input = judgeInputId(row);
    const labelKey = JSON.stringify(DIMENSIONS.map((key) => labels[key]));
    if (inputLabels.has(input) && inputLabels.get(input) !== labelKey) {
      fail("labels", "must agree for identical source and Russian text");
    }
    inputLabels.set(input, labelKey);
  }
  return rows;
}

export function judgeInputId({ source, russian }) {
  return sha256(JSON.stringify([source, russian]));
}

// Fixture IDs sometimes reveal the intended defect. Use opaque IDs and a stable,
// non-fixture order for the packet; the separate comparison report holds the join key.
export function reviewId({ id, source, russian }) {
  return sha256(JSON.stringify([id, source, russian])).slice(0, 16);
}

export function buildReviewPacket(cases) {
  return {
    rubricVersion: RUBRIC_VERSION,
    instructions: [
      "Read the whole pair independently; the English is authoritative. Wording, idiom and sentence order can differ.",
      "Duration: check the number and unit. Timing: separately check which event starts the window.",
      "Eligibility: check that the Final Sale exception has the same scope, or stays absent when the source has none.",
      "Added conditions: flag unsupported or stricter non-Final-Sale requirements, not deadline or eligibility changes. A restated source requirement is fine.",
      "Record reviewId, reviewer and date, yes/no/unclear for each check, brief evidence for no or unclear, and any naturalness or other concerns separately. Only bilingual human review can sign off.",
    ],
    cases: cases.map(({ id, source, russian }) => ({
      reviewId: reviewId({ id, source, russian }), source, russian,
    })).sort((a, b) => a.reviewId.localeCompare(b.reviewId, "en")),
  };
}
