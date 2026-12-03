import { z } from "zod/v4";
import { ResilientExportError } from "./resilient-proof";

export const MAX_RETAIL_ROWS = 100;
export const MAX_RETAIL_REPRESENTATIONS = 8;
export const MAX_RETAIL_TEXT = 200;
export const MAX_RETAIL_ANCESTOR_DEPTH = 64;

const scopeSelectors = z.enum([
  "legacy-order-card",
  "js-order-card",
  "order-card-component",
  "detail-summary",
  "order-summary",
  "payment-summary",
  "payment-plan-summary",
  "list-header",
  "dialog",
  "popover",
  "shipments",
  "shipments-left-grid",
  "purchased-items",
]);
export type RetailScopeSelector = z.infer<typeof scopeSelectors>;

const scopeReasons = z.enum([
  "RETAIL_CONTAINERS_MISSING",
  "RETAIL_SCOPE_LIMIT",
  "RETAIL_CONTAINER_NOT_CURRENT",
  "RETAIL_CONTAINER_NESTED",
  "RETAIL_ROW_SCOPES_OVERLAP",
  "RETAIL_FIELDS_UNOWNED",
  "RETAIL_ROW_LIMIT",
  "RETAIL_TITLE_COUNT",
  "RETAIL_TITLE_NOT_CURRENT",
  "RETAIL_TITLE_EMPTY",
  "RETAIL_PRODUCT_URL_UNSAFE",
  "RETAIL_PRODUCT_PATH_INVALID",
  "RETAIL_PRODUCT_IDENTITY_CONFLICT",
]);
const fieldReasons = z.enum([
  "RETAIL_QUANTITY_FORMAT",
  "RETAIL_QUANTITY_CONFLICT",
  "RETAIL_PRICE_EVIDENCE_MISSING",
  "RETAIL_PRICE_FORMAT",
  "RETAIL_PRICE_CONFLICT",
  "RETAIL_PRICE_ROLE",
  "RETAIL_LINE_TOTAL_CONFLICT",
  "RETAIL_LINE_TOTAL_UNSAFE",
]);

export type RetailScopeReason = z.infer<typeof scopeReasons>;
export type RetailFieldReason = z.infer<typeof fieldReasons>;

// A full representation must consist of field vocabulary before any prefix is
// retained. Unknown prose, URLs, contact details and payment-like numbers fail
// the allowlist. Parsed numbers from accepted grammar have separate fields.
const excerptLimit = 64;
function safeExcerpt(value: string): boolean {
  return (
    /^(?:(?:qty|quantity|units?|pack|of|unit price|per unit|(?:line|item) total|INR|USD|EUR|GBP|AUD|CAD)\b|[\d\s₹$€£.,:=+–-])+$/i.test(
      value,
    ) &&
    !/\d{10,}|(?:\d[ .-]?){13,}/.test(value) &&
    !/(?:\d[ .-]?){3,}[ .-]-?(?:\d[ .-]?){3,}/.test(value)
  );
}

const representationSchema = z.strictObject({
  excerpt: z.string().max(excerptLimit).refine(safeExcerpt).optional(),
  value: z.int().nonnegative().optional(),
  omitted: z.literal(true).optional(),
  truncated: z.literal(true).optional(),
});

export function retailRepresentation(
  value: string,
  parsed: number | undefined,
): z.infer<typeof representationSchema> {
  if (!safeExcerpt(value)) return { omitted: true };
  const excerpt = value.slice(0, excerptLimit).trimEnd();
  const usable = safeExcerpt(excerpt);
  return {
    excerpt: usable ? excerpt : undefined,
    value: parsed,
    omitted: usable ? undefined : true,
    truncated: value.length > excerptLimit ? true : undefined,
  };
}

const count = z.int().min(0).max(MAX_RETAIL_ROWS).optional();
const quantityEvidenceSchema = z.strictObject({
  state: z.enum([
    "absent",
    "provably-empty",
    "explicit-valid",
    "present-unusable",
  ]),
  rootCount: z.int().min(0).max(MAX_RETAIL_ROWS),
});
export type RetailQuantityEvidence = z.infer<typeof quantityEvidenceSchema>;

const ownershipSchema = z.strictObject({
  selector: scopeSelectors,
  relation: z.enum(["self", "ancestor"]),
  depth: z.int().min(0).max(MAX_RETAIL_ANCESTOR_DEPTH),
  component: z
    .enum(["purchased-items", "shipments", "shipments-left-grid"])
    .optional(),
  wrapperCount: count,
  shipmentCount: count,
  gridCount: count,
  identityConflict: z.boolean(),
});
const context = {
  rowIndex: z
    .int()
    .min(0)
    .max(MAX_RETAIL_ROWS - 1)
    .optional(),
  rowCount: count,
  containerCount: count,
  matchCount: count,
};

export const resilientRetailDiagnosticSchema = z.discriminatedUnion("stage", [
  z.strictObject({
    stage: z.literal("retail-scope"),
    reason: scopeReasons,
    ...context,
    ownership: ownershipSchema.optional(),
    expectedCount: count,
    expectedAsin: z
      .string()
      .regex(/^[A-Z0-9]{10}$/)
      .optional(),
    actualAsin: z
      .string()
      .regex(/^[A-Z0-9]{10}$/)
      .optional(),
  }),
  z.strictObject({
    stage: z.literal("retail-field"),
    reason: fieldReasons,
    ...context,
    asin: z.string().regex(/^[A-Z0-9]{10}$/),
    field: z.enum(["quantity", "unit-price", "line-total"]),
    expected: z.enum([
      "positive-integer",
      "current-inr-unit-price",
      "current-inr-line-total",
    ]),
    expectedValue: z.int().nonnegative().optional(),
    actual: z.array(representationSchema).max(MAX_RETAIL_REPRESENTATIONS),
    blockedCount: count,
    omitted: z.literal(true).optional(),
    quantityEvidence: quantityEvidenceSchema.optional(),
  }),
]);
export type ResilientRetailDiagnostic = z.infer<
  typeof resilientRetailDiagnosticSchema
>;

const retailDiagnostics = new WeakMap<
  ResilientExportError,
  ResilientRetailDiagnostic
>();

export function resilientRetailFailure(
  diagnostic: ResilientRetailDiagnostic,
): ResilientExportError {
  const error = new ResilientExportError("SYSTEMIC_FAILURE");
  retailDiagnostics.set(error, diagnostic);
  return error;
}

export function getResilientRetailDiagnostic(
  error: ResilientExportError,
): ResilientRetailDiagnostic | undefined {
  return retailDiagnostics.get(error);
}
