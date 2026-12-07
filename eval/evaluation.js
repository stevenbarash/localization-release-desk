const REQUIRED_FIELDS = ["number", "timing", "exclusion"];

export const FIXTURES = [
  {
    id: "delivery-anchor",
    revision: 1,
    source: "Not quite your thing? You can return it within 14 days of delivery. Final Sale items are excluded.",
    expected: { number: 14, unit: "days", timing: "delivery", exclusion: true },
    translation: "Не совсем то, что вы искали? Вы можете вернуть товар в течение 14 дней с момента доставки. Товары Final Sale возврату не подлежат.",
    alternatives: ["в течение 14 дней после доставки", "не позднее 14 дней со дня получения"],
  },
  {
    id: "purchase-anchor",
    revision: 2,
    source: "Not quite your thing? You can return it within 14 days of purchase. Final Sale items are excluded.",
    expected: { number: 14, unit: "days", timing: "purchase", exclusion: true },
    translation: "Не подошло? Верните товар в течение 14 дней со дня покупки. Товары Final Sale возврату не подлежат.",
    alternatives: ["в течение 14 дней после покупки", "не позднее 14 дней с момента приобретения"],
  },
  {
    id: "final-sale-exclusion",
    revision: 3,
    source: "You can return this item within 14 days of purchase. Final Sale items are excluded from returns.",
    expected: { number: 14, unit: "days", timing: "purchase", exclusion: true },
    translation: "Вы можете вернуть товар в течение 14 дней со дня покупки. Товары Final Sale возврату не подлежат.",
  },
  {
    id: "negative-wrong-timing",
    revision: 2,
    source: "Not quite your thing? You can return it within 14 days of purchase. Final Sale items are excluded.",
    expected: { number: 14, unit: "days", timing: "purchase", exclusion: true },
    translation: "Не подошло? Вы можете вернуть товар в течение 14 дней с момента доставки. Товары Final Sale возврату не подлежат.",
    intentionallyWrong: "timing",
  },
];

export function validateOutputSchema(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { valid: false, reason: "Expected an object." };
  if (typeof value.russian !== "string" || value.russian.trim() === "" || value.russian.length > 1200) return { valid: false, reason: "russian must be a non-empty string of at most 1200 characters." };
  if (typeof value.reviewerNote !== "string" || value.reviewerNote.trim() === "" || value.reviewerNote.length > 360) return { valid: false, reason: "reviewerNote must be a non-empty string of at most 360 characters." };
  return { valid: true };
}

const CYRILLIC = "\u0400-\u04FF";
const WORD = (stem) => new RegExp(`(?:^|[^${CYRILLIC}])(?:${stem})[${CYRILLIC}]*`, "iu");
const TIMING = {
  purchase: [WORD("покупк"), WORD("приобретен"), WORD("приобретени")],
  delivery: [WORD("доставк"), WORD("получени"), WORD("вручени")],
};
const FINAL_SALE = /(?:\bfinal\s*sale\b|товар[а-яё]*\s+финальн[а-яё]*\s+распродаж[а-яё]*)/iu;
const EXPLICIT_EXCLUSION = /(?:не\s+(?:подлежат|подлежит|принимаются|принимается|возвращаются|возвращается)|нельзя\s+вернуть|возврату\s+не\s+подлеж\w*)/iu;
const EXPLICIT_ALLOWED = /(?:можно\s+вернуть|можно\s+возвращать|разрешен[а-яё]*\s+возврат)/iu;

function numberCheck(text, expected) {
  const matches = [...text.matchAll(/(\d+|четырнадцать|четырнадцати)\s*(дн(?:я|ей|и)?|сут(?:ки|ок)?|час(?:а|ов)?)/giu)];
  const numbers = matches.map(([_, raw]) => {
    const word = raw.toLocaleLowerCase("ru");
    return word.startsWith("четырнадц") ? 14 : Number(raw);
  });
  if (!matches.length) return { status: "human_review", reason: "Could not confidently identify a number with its unit." };
  const units = matches.map(([, , unit]) => /час/iu.test(unit) ? "hours" : "days");
  if (new Set(units).size > 1) return { status: "human_review", reason: "Multiple number-unit pairs appear; determine which qualifies the return window." };
  if (numbers.some((n) => n !== expected.number) || units[0] !== expected.unit) return { status: "fail", reason: `Found ${numbers.join(", ")} ${units.join(", ")}; expected ${expected.number} ${expected.unit}.` };
  return { status: "pass", reason: `Return-window value and unit match ${expected.number} ${expected.unit}.` };
}

function timingCheck(text, expected) {
  if (!expected) return { status: "not_applicable", reason: "This fixture checks the exclusion only." };
  const mentions = Object.fromEntries(Object.entries(TIMING).map(([key, patterns]) => [key, patterns.some((pattern) => pattern.test(text))]));
  if (mentions.purchase && mentions.delivery) return { status: "human_review", reason: "Both purchase and delivery vocabulary appear; determine which event anchors the deadline." };
  if (!mentions.purchase && !mentions.delivery) return { status: "human_review", reason: "No recognized timing anchor; an unfamiliar idiom needs bilingual review." };
  const observed = mentions.purchase ? "purchase" : "delivery";
  return observed === expected ? { status: "pass", reason: `Timing anchor matches ${expected}.` } : { status: "fail", reason: `Timing anchor is ${observed}; expected ${expected}.` };
}

function exclusionCheck(text, expected) {
  if (expected === undefined) return { status: "not_applicable", reason: "This fixture does not assess an exclusion." };
  if (!FINAL_SALE.test(text)) return { status: "human_review", reason: "Final Sale category is not recognized; verify how the category is expressed." };
  const categoryClause = text.split(/[.!?;\n]/u).find((clause) => FINAL_SALE.test(clause));
  const excludesCategory = EXPLICIT_EXCLUSION.test(categoryClause ?? "");
  const explicitlyAllows = EXPLICIT_ALLOWED.test(categoryClause ?? "");
  if (excludesCategory && !explicitlyAllows) return expected ? { status: "pass", reason: "Final Sale exclusion is present in its clause." } : { status: "fail", reason: "Translation adds a Final Sale exclusion absent from source." };
  if (explicitlyAllows && !excludesCategory) return expected ? { status: "fail", reason: "Final Sale items are explicitly stated to be returnable." } : { status: "pass", reason: "No unsupported Final Sale exclusion." };
  return { status: "human_review", reason: "Exclusion wording is ambiguous or conflicting; verify manually." };
}

export function evaluateTranslation(fixture, output) {
  const schema = validateOutputSchema(output);
  if (!schema.valid) return { fixture: fixture.id, schema, checks: null, overall: "clear_fail" };
  const checks = {
    number: fixture.expected.number === undefined ? { status: "not_applicable", reason: "This fixture does not assess a number." } : numberCheck(output.russian, fixture.expected),
    timing: timingCheck(output.russian, fixture.expected.timing),
    exclusion: exclusionCheck(output.russian, fixture.expected.exclusion),
  };
  const statuses = REQUIRED_FIELDS.map((field) => checks[field].status).filter((status) => status !== "not_applicable");
  const overall = statuses.includes("fail") ? "clear_fail" : statuses.includes("human_review") ? "human_review" : "advisory_pass_needs_human_signoff";
  return { fixture: fixture.id, schema, checks, overall };
}

export const HUMAN_SIGNOFF_RUBRIC = [
  "Bilingual reviewer confirms the Russian preserves the source proposition and is natural, grammatical, and appropriate for customer-facing retail copy.",
  "Reviewer independently verifies the exact deadline value, unit, and anchor (delivery versus purchase); equivalent idiomatic expressions are acceptable.",
  "Reviewer verifies Final Sale items remain excluded, without broadening the exclusion to other products or implying different return eligibility.",
  "Record reviewer, fixture ID, source revision, exact translation, result per dimension, short naturalness comment, and signoff date. A machine pass is advisory, never approval.",
].join(" ");
