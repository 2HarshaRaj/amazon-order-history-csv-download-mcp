import { z } from "zod/v4";
import { ResilientExportError, type GlobalReason } from "./resilient-proof";

const count = z.int().min(0).max(100000);
const orderId = z.string().regex(
  /^(?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i,
);
const filter = z.string().regex(/^(?:last30|year-\d{4})$/);
const cursor = z.strictObject({
  kind: z.enum(["page", "startIndex"]),
  value: z.int().min(0).max(9999),
});
const cursorRejection = z.enum([
  "PATH", "FILTER", "QUERY", "CURSOR_MISSING", "CURSOR_MULTIPLE",
  "CURSOR_KIND", "CURSOR_VALUE",
]);
export type CursorRejection = z.infer<typeof cursorRejection>;

const predicate = z.enum([
  "LIST_NAVIGATION_REJECTED", "LIST_CLASSIFICATION_REJECTED",
  "CARD_HIDDEN", "CARD_NESTED_RECORD", "CARD_TEXT_MISSING",
  "CARD_ID_MISSING", "CARD_DATE_MISSING", "CARD_DATE_INVALID",
  "CARD_ALREADY_SEEN", "CARD_YEAR_MISMATCH", "CARD_HEADER_ID_MISMATCH",
  "CARD_HEADER_DATE_MISMATCH", "CARD_NODE_BOUND", "CARD_HEADER_COUNT",
  "CARD_HEADER_NOT_OWNED", "CARD_HEADER_NOT_CURRENT", "CARD_TEXT_BOUND",
  "CARD_PLACEMENT_COUNT",
  "CARD_DATA_ID_MISMATCH", "CARD_IDENTITY_COUNT", "CARD_IDENTITY_MISMATCH",
  "CARD_HEADER_LABEL_MISSING", "DIGITAL_DUPLICATE_EXCLUSION",
  "PAGE_NODE_BOUND", "PAGE_HEADER_COUNT",
  "PAGE_CARD_NOT_CURRENT", "PAGE_HEADER_ID_COUNT", "PAGE_DUPLICATE_ID",
  "FILTER_SELECT_COUNT", "FILTER_SELECT_OWNERSHIP", "FILTER_SELECTED_VALUE",
  "FILTER_OPTION_COUNT", "FILTER_OPTION_DISABLED", "FILTER_OPTION_LABEL",
  "DECLARED_COUNT_INVALID", "UNOWNED_ORDER_EVIDENCE", "PAGER_STRUCTURE",
  "PAGER_SELECTED_ORDINAL", "NEXT_STRUCTURE", "NEXT_DUPLICATE",
  "NEXT_DISABLED_CONTRADICTION", "NEXT_CONTROL_INVALID", "NEXT_HREF_MISSING",
  "PAGE_RECORD_COUNT_MISMATCH", "PAGE_IDENTITY_SET_MISMATCH", "PAGE_RECORD_BOUND",
  "DECLARED_COUNT_CHANGED", "DECLARED_COUNT_REQUIRED", "OBSERVED_COUNT_EXCEEDS_DECLARED",
  "EMPTY_PAGE_UNPROVEN", "TERMINAL_LATER_ORDINAL", "TERMINAL_COUNT_MISMATCH",
  "TERMINAL_DISABLED_NEXT_REQUIRED", "DISCOVERY_DATE_CHANGED",
  "NEXT_AFTER_DECLARED_COUNT", "NEXT_PAGE_CAP", "ORDER_CAP",
  "NEXT_ROUTE_UNSAFE", "NEXT_CURSOR_INVALID", "NEXT_CURSOR_KIND_CHANGED",
  "NEXT_CURSOR_NONCONSECUTIVE", "NEXT_OFFSET_RECORD_COUNT",
  "BILL_OWNED_ACTIONS", "BILL_TRANSACTION_OR_PAYMENT_ROUTE",
  "BILL_TRANSACTION_QUERY", "BILL_BODY_OWNERSHIP", "BILL_CATALOGUE_BINDING",
  "BILL_DESCRIPTOR_OR_IMAGE", "BILL_HEADER_FIELDS", "BILL_WIDGET_CONTROLS",
  "BILL_WIDGET_TOGGLE_JSON", "BILL_WIDGET_TOGGLE_FIELDS",
  "BILL_WIDGET_STYLE_COUNT", "BILL_WIDGET_STYLE_OWNERSHIP",
  "BILL_WIDGET_STYLE_CONTENT", "BILL_UNACCOUNTED_ELEMENT",
  "BILL_UNACCOUNTED_IMAGE_STYLE", "BILL_UNACCOUNTED_TEXT",
  "BILL_WIDGET_SCRIPT_COUNT", "BILL_WIDGET_SCRIPT_OWNERSHIP",
  "BILL_WIDGET_SCRIPT_ATTRIBUTES", "BILL_WIDGET_SCRIPT_LENGTH",
  "BILL_WIDGET_SCRIPT_DIGEST",
]);

export const discoveryDiagnosticSchema = z.strictObject({
  stage: z.literal("discovery"),
  phase: z.enum(["navigation", "card", "page-dom", "page-count", "terminal", "next"]),
  predicate,
  filter: filter.optional(),
  page: z.int().min(1).max(20).optional(),
  cardIndex: count.optional(),
  orderId: orderId.optional(),
  matchedOrderId: orderId.optional(),
  listReason: z.string().regex(/^LIST_[A-Z_]{1,64}$/).optional(),
  declaredCount: count.nullable().optional(),
  previousDeclaredCount: count.nullable().optional(),
  observedCount: count.optional(),
  recordCount: count.optional(),
  expectedCount: count.optional(),
  matchCount: count.optional(),
  ownedScriptCount: count.optional(),
  unownedScriptBytes: z.int().min(0).max(400000).optional(),
  unownedScriptInCardShell: z.boolean().optional(),
  lastVisiblePage: count.optional(),
  displayedPage: count.optional(),
  nextPresent: z.boolean().optional(),
  disabledNext: z.boolean().optional(),
  selectedFilter: z.union([filter, z.literal("other")]).optional(),
  cursorRejection: cursorRejection.optional(),
  cursor: cursor.nullable().optional(),
  nextCursor: cursor.nullable().optional(),
  expectedCursor: cursor.optional(),
});
export type DiscoveryDiagnostic = z.infer<typeof discoveryDiagnosticSchema>;
export type DiscoveryRejection = Omit<DiscoveryDiagnostic, "stage" | "phase">;

const diagnostics = new WeakMap<Error, DiscoveryDiagnostic>();

/** Keep owner-local metadata off the public error and preserve the first rejection. */
export function attachDiscoveryDiagnostic<T extends Error>(
  error: T,
  diagnostic: Omit<DiscoveryDiagnostic, "stage">,
): T {
  diagnostics.set(error, { stage: "discovery", ...diagnostic, ...diagnostics.get(error) });
  return error;
}

export function enrichDiscoveryDiagnostic(
  error: unknown,
  context: Pick<DiscoveryDiagnostic, "page" | "filter" | "cursor" | "observedCount" | "recordCount" | "previousDeclaredCount">,
): void {
  const diagnostic = getDiscoveryDiagnostic(error);
  if (diagnostic && error instanceof Error)
    diagnostics.set(error, { ...context, ...diagnostic });
}

export function getDiscoveryDiagnostic(error: unknown): DiscoveryDiagnostic | undefined {
  return error instanceof Error ? diagnostics.get(error) : undefined;
}

export function discoveryFailure(
  diagnostic: Omit<DiscoveryDiagnostic, "stage">,
  reason: GlobalReason = "DISCOVERY_UNPROVEN",
): ResilientExportError {
  return attachDiscoveryDiagnostic(new ResilientExportError(reason), diagnostic);
}
