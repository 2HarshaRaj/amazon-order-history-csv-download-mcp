import { z } from "zod/v4";
import { ResilientExportError } from "./resilient-proof";

export const MAX_RETAIL_ROWS = 100;

const domReasons = z.enum([
  "RETAIL_CONTAINERS_MISSING",
  "RETAIL_CONTAINER_LIMIT",
  "RETAIL_CONTAINER_NOT_CURRENT",
  "RETAIL_CONTAINER_NESTED",
  "RETAIL_ROW_SCOPES_OVERLAP",
  "RETAIL_FIELDS_UNOWNED",
  "RETAIL_ROW_LIMIT",
  "RETAIL_TITLE_COUNT",
  "RETAIL_TITLE_NOT_CURRENT",
  "RETAIL_TITLE_EMPTY",
  "RETAIL_PRICE_COUNT",
  "RETAIL_PRICE_NOT_CURRENT",
  "RETAIL_PRICE_STRUCK_DESCENDANT",
  "RETAIL_PRICE_PAIR_STRUCTURE",
  "RETAIL_PRICE_PAIR_NOT_CURRENT",
  "RETAIL_PRICE_EVIDENCE_MISSING",
  "RETAIL_QUANTITY_COUNT",
  "RETAIL_QUANTITY_NOT_CURRENT",
  "RETAIL_QUANTITY_FORMAT",
]);
const comparisonReasons = z.enum([
  "RETAIL_PROOF_MISSING",
  "RETAIL_ITEMS_EMPTY",
  "RETAIL_ITEM_COUNT_MISMATCH",
  "RETAIL_ROW_INVALID",
  "RETAIL_PRODUCT_URL_UNSAFE",
  "RETAIL_PRODUCT_PATH_INVALID",
  "RETAIL_ASIN_MISMATCH",
  "RETAIL_NAME_MISMATCH",
  "RETAIL_QUANTITY_UNSAFE",
  "RETAIL_QUANTITY_MISMATCH",
  "RETAIL_PRICE_MISMATCH",
]);

export type RetailDomReason = z.infer<typeof domReasons>;
export type RetailComparisonReason = z.infer<typeof comparisonReasons>;

const count = z.int().min(0).max(MAX_RETAIL_ROWS).optional();
const rowFields = {
  rowIndex: z
    .int()
    .min(0)
    .max(MAX_RETAIL_ROWS - 1)
    .optional(),
  rowCount: count,
  itemCount: count,
};

export const resilientRetailDiagnosticSchema = z.discriminatedUnion("stage", [
  z.strictObject({
    stage: z.literal("retail-dom"),
    reason: domReasons,
    ...rowFields,
    containerCount: count,
    matchCount: count,
  }),
  z.strictObject({
    stage: z.literal("retail-comparison"),
    reason: comparisonReasons,
    ...rowFields,
  }),
]);
export type ResilientRetailDiagnostic = z.infer<
  typeof resilientRetailDiagnosticSchema
>;

// Keep owner-local metadata off the error that the CLI and callers receive.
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
