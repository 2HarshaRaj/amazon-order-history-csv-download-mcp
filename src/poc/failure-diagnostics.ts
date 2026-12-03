/** Protected owner-local reports. Only bounded, sanitized evidence crosses the writer. */
import { randomUUID } from "crypto";
import { execFile } from "child_process";
import { constants, Stats } from "fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
  chmod,
} from "fs/promises";
import { homedir } from "os";
import { dirname, join, resolve } from "path";
import { promisify } from "util";
import { version as playwrightVersion } from "playwright/package.json";
import { z } from "zod/v4";
import type { Page } from "playwright";
import {
  captureExceptions, diagnosticRoute, fatalEvidenceSchema, type FatalEvidence, type FatalPhase,
  navigationSchema, type NavigationEvidence,
} from "./fatal-evidence";
import { resilientRetailDiagnosticSchema } from "./resilient-retail-diagnostics";
import { discoveryDiagnosticSchema } from "./resilient-discovery-diagnostics";
import { getDiscoveryDiagnostic } from "./resilient-discovery-diagnostics";
import { getResilientRetailDiagnostic } from "./resilient-retail-diagnostics";
import { ORDER_LOCAL_REASONS, ResilientExportError, type OrderLocalReason } from "./resilient-proof";

export const DIAGNOSTIC_DIRECTORY = join(
  homedir(),
  ".amazon-order-history-poc",
  "failure-reports",
);
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_REPORTS = 50;
export const MAX_REPORT_BYTES = 128 * 1024;
const MAX_EVENTS = 200;
const MAX_LINES = 100;
const REPORT_NAME =
  /^failure-(\d{13})-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.json(?:\.tmp)?$/;

const failureStageSchema = z.enum([
  "browser",
  "shutdown",
  "list",
  "detail",
  "adjustments",
  "items",
  "invoice",
  "validation",
  "reconciliation",
  "output",
]);
export type FailureStage = z.infer<typeof failureStageSchema>;

/** Fixed Amazon Now codes only; no page-derived labels or exception text. */
export const NOW_CHECKPOINTS = [
  "NOW_NAVIGATION",
  "NOW_TRACKING_IDENTITY",
  "NOW_DETAILS_CONTROL",
  "NOW_DIALOG_OPEN",
  "NOW_DIALOG_IDENTITY",
  "NOW_BILL_SUMMARY",
  "NOW_ITEMS_FEES",
  "NOW_PARSING",
] as const;
export const NOW_PARSER_FAILURES = [
  "NOW_PARSE_QUANTITY_MISSING",
  "NOW_PARSE_QUANTITY_DUPLICATE",
  "NOW_PARSE_QUANTITY_INVALID",
  "NOW_PARSE_NAME_MISSING",
  "NOW_PARSE_NAME_DUPLICATE",
  "NOW_PARSE_IDENTIFIERS_CONFLICT",
] as const;
export const NOW_OWNERSHIP_FAILURES = [
  "NOW_NON_ITEM_REGION_INVALID",
  "NOW_ITEM_QUANTITY_MISSING",
  "NOW_ITEM_EVIDENCE_EXCESSIVE",
  "NOW_ITEM_QUANTITY_AMBIGUOUS",
  "NOW_ITEM_IMAGE_AMBIGUOUS",
  "NOW_ITEM_BOUNDARY_INVALID",
  "NOW_ITEM_ROWS_OVERLAP",
  "NOW_ITEM_IMAGE_OWNER_INVALID",
  "NOW_ITEM_LINK_OWNER_INVALID",
  "NOW_ITEM_PRICE_OWNER_INVALID",
] as const;
export const NOW_DOM_FAILURES = [
  "NOW_DOM_BOUNDS_INVALID",
  "NOW_TRACKING_IDENTITY_INVALID",
  "NOW_DIALOG_IDENTITY_INVALID",
  "NOW_ORDER_STATUS_UNSUPPORTED",
  "NOW_BILL_SUMMARY_INVALID",
  "NOW_BILL_ROW_INVALID",
  "NOW_ITEM_OWNERSHIP_INVALID",
  ...NOW_OWNERSHIP_FAILURES,
  "NOW_ITEM_FIELDS_INVALID",
] as const;

const reasonCodeSchema = z.enum([
  "BROWSER_OPEN_FAILED",
  "BROWSER_CLOSE_FAILED",
  "ARGUMENT_INVALID",
  "RESULT_INVALID",
  "LIST_NAVIGATION_FAILED",
  "LIST_SELECTOR_MISSING",
  "LIST_FACTS_MISSING",
  "LIST_TOTAL_MISSING",
  "LIST_TOTAL_INVALID",
  "LIST_TOTAL_AMBIGUOUS",
  "LIST_TOTAL_READ_FAILED",
  "LIST_DUPLICATE_CONFLICT",
  "LIST_WALLET_LABEL_UNVERIFIED",
  "LIST_WALLET_LABEL_AMBIGUOUS",
  "LIST_WALLET_EVIDENCE_UNAVAILABLE",
  "LIST_WALLET_FUNDING_EXCLUDED",
  "LIST_DIGITAL_UPGRADE_EXCLUDED",
  "LIST_ORDER_UNRESOLVED",
  "LIST_DIGITAL_UNVERIFIED",
  "LIST_FLIGHT_BOOKING_EXCLUDED",
  "LIST_FLIGHT_UNVERIFIED",
  "LIST_CREDIT_CARD_BILL_PAYMENT_EXCLUDED",
  "LIST_CREDIT_CARD_BILL_UNVERIFIED",
  "DATE_RANGE_UNSUPPORTED",
  "DETAIL_NAVIGATION_FAILED",
  "DETAIL_SELECTOR_MISSING",
  "DETAIL_ORDER_MISMATCH",
  "DETAIL_TOTAL_MISSING",
  "DETAIL_TOTAL_INVALID",
  "DETAIL_TOTAL_AMBIGUOUS",
  "DETAIL_TOTAL_READ_FAILED",
  "NOW_EXTRACTION_FAILED",
  ...NOW_CHECKPOINTS,
  ...NOW_PARSER_FAILURES,
  ...NOW_DOM_FAILURES,
  "LIST_DETAIL_TOTAL_DIFFER",
  "ADJUSTMENT_READ_FAILED",
  "ADJUSTMENT_AMOUNT_INVALID",
  "SUMMARY_SELECTOR_MISSING",
  "ITEM_EXTRACTION_FAILED",
  "ITEMS_EMPTY",
  "ITEM_ROW_FAILED",
  "ITEM_SHAPE_AMBIGUOUS",
  "ITEM_CONTAINERS",
  "STRATEGY_STARTED",
  "STRATEGY_EMPTY",
  "STRATEGY_FOUND",
  "STRATEGY_FAILED",
  "INVOICE_NAVIGATION_FAILED",
  "INVOICE_SELECTOR_MISSING",
  "INVOICE_EXTRACTION_FAILED",
  "INVOICE_ITEMS_EMPTY",
  "INVOICE_FALLBACK_USED",
  "CANCELLED_LIST_USED",
  "EXPORT_METADATA_INVALID",
  "ORDER_FACTS_INVALID",
  "ITEM_FACTS_INVALID",
  "ORDER_TOTAL_INVALID",
  "UNIT_PRICE_INVALID",
  "ITEM_TOTAL_INVALID",
  "TOTAL_MISMATCH",
  "OUTPUT_WRITE_FAILED",
  "AUTHENTICATION_REQUIRED",
]);
export type ReasonCode = z.infer<typeof reasonCodeSchema>;

type MoneyFact = { amount: number; currency: string } | undefined;
interface ItemFacts {
  asin?: string;
  productName: string;
  quantity: number;
  unitPrice?: MoneyFact;
  itemTotal?: MoneyFact;
  extractionSource?: string;
}
interface SummaryFacts {
  orderId: string;
  orderDate: string;
  status?: string;
  orderTotal?: MoneyFact;
  cancelledItems?: ItemFacts[];
}
interface AdjustmentFacts {
  type: string;
  label: string;
  amount?: MoneyFact;
  extractionSource: string;
}
interface DetailFacts {
  orderTotal?: MoneyFact;
  orderTotalSource?: string;
  extractionSource: string;
  items: ItemFacts[];
  adjustments: AdjustmentFacts[];
}

interface SummaryEvidence {
  orderId?: string;
  orderDate?: string;
  status?: "cancelled";
  orderTotalPaise?: number;
  currency: "INR";
}
interface ItemEvidence {
  lineIndex: number;
  asin?: string;
  productName?: string;
  quantity?: number;
  unitPricePaise?: number;
  itemTotalPaise?: number;
  extractionSource?: string;
}
interface AdjustmentEvidence {
  adjustmentIndex: number;
  type?: string;
  label?: string;
  amountPaise?: number;
  extractionSource?: string;
}
interface DiagnosticEvent {
  stage: FailureStage;
  reason: ReasonCode;
  elapsedMs: number;
  orderIndex?: number;
  lineIndex?: number;
  count?: number;
  strategyIndex?: number;
  category?: FailureReport["failure"]["category"];
}
interface StageTiming {
  stage: FailureStage;
  durationMs: number;
  orderIndex?: number;
}
interface Reconciliation {
  itemsPaise: number;
  adjustmentsPaise: number;
  expectedPaise: number;
  actualPaise: number;
  differencePaise: number;
  tolerancePaise: number;
}
const pendingEvidenceSchema = z.strictObject({
  reason: z.enum(ORDER_LOCAL_REASONS),
  navigation: z.array(navigationSchema).max(24),
  detailTotal: fatalEvidenceSchema.shape.detailTotal,
});

export interface FailureReport {
  schemaVersion: number;
  runId: string;
  timestamp: string;
  failure: {
    stage: FailureStage;
    reason: ReasonCode;
    category:
      | "authentication"
      | "validation"
      | "timeout"
      | "filesystem-permission"
      | "storage-full"
      | "filesystem-path"
      | "operation-failed";
  };
  runtime: { node: string; playwright: string; chromium?: string };
  counts: {
    pagesScanned: number;
    selectedOrders: number;
    items: number;
    adjustments: number;
  };
  selectedOrders: SummaryEvidence[];
  order?: SummaryEvidence & { orderIndex?: number };
  lineIndex?: number;
  adjustmentIndex?: number;
  items: ItemEvidence[];
  adjustments: AdjustmentEvidence[];
  extractionSource?: string;
  orderTotalSource?: "order-detail-grand-total" | "amazon-now-you-pay";
  reconciliation?: Reconciliation;
  events: DiagnosticEvent[];
  timings: StageTiming[];
  truncated: boolean;
  fatal?: FatalEvidence;
  pending?: z.infer<typeof pendingEvidenceSchema>;
  discovery?: z.infer<typeof discoveryDiagnosticSchema>;
  retail?: z.infer<typeof resilientRetailDiagnosticSchema>;
  evidenceOmitted?: boolean;
}

function category(
  error: unknown,
  authenticationRequired: boolean,
): FailureReport["failure"]["category"] {
  if (authenticationRequired) return "authentication";
  if (error instanceof DiagnosticError) return error.category;
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return "timeout";
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") return "filesystem-permission";
    if (code === "ENOSPC" || code === "EDQUOT") return "storage-full";
    if (["ENOENT", "ENOTDIR", "EISDIR", "EEXIST"].includes(code ?? ""))
      return "filesystem-path";
  }
  return "operation-failed";
}

const diagnosticMoney = z.object({
  amount: z.number().finite(),
  currency: z.literal("INR"),
});
const diagnosticTitle = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine(
    (value) =>
      ![...value].some(
        (character) =>
          character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ) &&
      !/[<>]|https?:|www\.|@|\b(?:otp|cvv|password|credentials?|authorization|bearer|session|csrf|cookie|token|recipient|address|phone|email|upi|billing)\b|(?:\p{N}[\s()./+-]*){10,}/iu.test(
        value,
      ),
  );

const ORDER_ID =
  /^(?:\d{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const ADJUSTMENT_LABEL =
  /^(?:(?:shipping|delivery|handling)(?: (?:charge|fee|discount|promotion))?s?|marketplace fee|discount|promotion(?: applied)?|tax|gst|vat|gift wrap|cash\s*\/\s*pay on delivery fee)$/i;
const extractionSourceSchema = z.enum([
  "amazon-now-order-details",
  "amazon-now-bill-summary",
  "order-detail",
  "invoice-safe-fallback",
  "cancelled-order-list",
  "order-detail-summary",
]);
const categorySchema = z.enum([
  "authentication",
  "validation",
  "timeout",
  "filesystem-permission",
  "storage-full",
  "filesystem-path",
  "operation-failed",
]);
const paiseSchema = z.number().int().safe();
const countSchema = paiseSchema.nonnegative();
const orderIndexSchema = countSchema.max(49);
const versionSchema = z
  .string()
  .max(64)
  .regex(
    /^v?\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|next|nightly|pre|canary)[\d.a-f-]*)?$/,
  );
const summaryEvidenceSchema = z
  .object({
    orderId: z.string().max(36).regex(ORDER_ID).optional(),
    orderDate: z
      .string()
      .max(10)
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine((value) => {
        const parsed = new Date(`${value}T00:00:00.000Z`);
        return (
          Number.isFinite(parsed.getTime()) &&
          parsed.toISOString().slice(0, 10) === value
        );
      })
      .optional(),
    status: z.literal("cancelled").optional(),
    orderTotalPaise: paiseSchema.optional(),
    currency: z.literal("INR"),
  })
  .strict();

/** Independently validate every serializable field, including all nested objects.
 * Parsing creates a fresh data-only tree; caller properties/JSON hooks are never
 * passed through. Unknown keys and unsafe values reject the entire report. */
const failureReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    runId: z.string().max(36).uuid(),
    timestamp: z.string().max(40).datetime({ offset: true }),
    failure: z
      .object({
        stage: failureStageSchema,
        reason: reasonCodeSchema,
        category: categorySchema,
      })
      .strict(),
    runtime: z
      .object({
        node: versionSchema,
        playwright: versionSchema,
        chromium: z
          .string()
          .max(64)
          .regex(/^\d+(?:\.\d+){1,3}$/)
          .optional(),
      })
      .strict(),
    counts: z
      .object({
        pagesScanned: countSchema.max(20),
        selectedOrders: countSchema.max(50),
        items: countSchema,
        adjustments: countSchema,
      })
      .strict(),
    selectedOrders: z.array(summaryEvidenceSchema).max(50),
    order: summaryEvidenceSchema
      .extend({ orderIndex: orderIndexSchema.optional() })
      .strict()
      .optional(),
    lineIndex: countSchema.optional(),
    adjustmentIndex: countSchema.optional(),
    items: z
      .array(
        z
          .object({
            lineIndex: countSchema,
            asin: z
              .string()
              .max(10)
              .regex(/^[A-Z0-9]{10}$/)
              .optional(),
            productName: z
              .string()
              .refine((value) => value === value.trim())
              .pipe(diagnosticTitle)
              .optional(),
            quantity: countSchema.positive().optional(),
            unitPricePaise: paiseSchema.optional(),
            itemTotalPaise: paiseSchema.optional(),
            extractionSource: z.literal("amazon-now-verified-line-total-only").optional(),
          })
          .strict(),
      )
      .max(MAX_LINES),
    adjustments: z
      .array(
        z
          .object({
            adjustmentIndex: countSchema,
            type: z
              .enum([
                "shipping",
                "marketplace_fee",
                "discount",
                "promotion",
                "tax",
                "gift_wrap",
                "other",
              ])
              .optional(),
            label: z
              .string()
              .max(80)
              .regex(ADJUSTMENT_LABEL)
              .refine((value) =>
                [...value].every((character) => {
                  const code = character.charCodeAt(0);
                  return code >= 32 && code !== 127;
                }),
              )
              .optional(),
            amountPaise: paiseSchema.optional(),
            extractionSource: extractionSourceSchema.optional(),
          })
          .strict(),
      )
      .max(MAX_LINES),
    extractionSource: extractionSourceSchema.optional(),
    orderTotalSource: z.enum(["order-detail-grand-total", "amazon-now-you-pay"]).optional(),
    reconciliation: z
      .object({
        itemsPaise: paiseSchema,
        adjustmentsPaise: paiseSchema,
        expectedPaise: paiseSchema,
        actualPaise: paiseSchema,
        differencePaise: paiseSchema,
        tolerancePaise: z.literal(1),
      })
      .strict()
      .optional(),
    events: z
      .array(
        z
          .object({
            stage: failureStageSchema,
            reason: reasonCodeSchema,
            elapsedMs: countSchema,
            orderIndex: orderIndexSchema.optional(),
            lineIndex: countSchema.max(99).optional(),
            count: countSchema.optional(),
            strategyIndex: countSchema.max(5).optional(),
            category: categorySchema.optional(),
          })
          .strict(),
      )
      .max(MAX_EVENTS),
    timings: z
      .array(
        z
          .object({
            stage: failureStageSchema,
            durationMs: countSchema,
            orderIndex: orderIndexSchema.optional(),
          })
          .strict(),
      )
      .max(MAX_EVENTS),
    truncated: z.boolean(),
    fatal: fatalEvidenceSchema.optional(),
    pending: pendingEvidenceSchema.optional(),
    discovery: discoveryDiagnosticSchema.optional(),
    retail: resilientRetailDiagnosticSchema.optional(),
    evidenceOmitted: z.boolean().optional(),
  })
  .strict() satisfies z.ZodType<FailureReport>;

function paise(money: MoneyFact): number | undefined {
  const result = diagnosticMoney.safeParse(money);
  if (!result.success) return undefined;
  const value = Math.round(result.data.amount * 100);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Fail closed on suspicious titles; do not try to salvage arbitrary private text. */
export function safeDiagnosticTitle(value: string): string | undefined {
  const result = diagnosticTitle.safeParse(value);
  return result.success ? result.data : undefined;
}

function source(value: string): string | undefined {
  return [
    "amazon-now-order-details",
    "amazon-now-bill-summary",
    "order-detail",
    "invoice-safe-fallback",
    "cancelled-order-list",
    "order-detail-summary",
  ].includes(value)
    ? value
    : undefined;
}

function summaryFacts(summary: SummaryFacts): SummaryEvidence {
  return {
    orderId: ORDER_ID.test(summary.orderId) ? summary.orderId : undefined,
    orderDate: /^\d{4}-\d{2}-\d{2}$/.test(summary.orderDate)
      ? summary.orderDate
      : undefined,
    status: summary.status === "cancelled" ? "cancelled" : undefined,
    orderTotalPaise: paise(summary.orderTotal),
    currency: "INR",
  };
}

function itemFacts(item: ItemFacts, lineIndex: number): ItemEvidence {
  return {
    lineIndex,
    asin: /^[A-Z0-9]{10}$/.test(item.asin ?? "") ? item.asin : undefined,
    productName: safeDiagnosticTitle(item.productName),
    quantity:
      Number.isSafeInteger(item.quantity) && item.quantity > 0
        ? item.quantity
        : undefined,
    unitPricePaise: paise(item.unitPrice),
    itemTotalPaise: paise(item.itemTotal),
    extractionSource: item.extractionSource === "amazon-now-verified-line-total-only" ? item.extractionSource : undefined,
  };
}

function adjustmentFacts(
  adjustment: AdjustmentFacts,
  adjustmentIndex: number,
): AdjustmentEvidence {
  const allowedType = [
    "shipping",
    "marketplace_fee",
    "discount",
    "promotion",
    "tax",
    "gift_wrap",
    "other",
  ].includes(adjustment.type)
    ? adjustment.type
    : undefined;
  // Unknown summary labels can contain contact/payment data. Only retain known fee labels.
  const label = ADJUSTMENT_LABEL.test(adjustment.label)
    ? adjustment.label
    : undefined;
  return {
    adjustmentIndex,
    type: allowedType,
    label,
    amountPaise: paise(adjustment.amount),
    extractionSource: source(adjustment.extractionSource),
  };
}

export class DiagnosticError extends Error {
  constructor(
    readonly stage: FailureStage,
    readonly reason: ReasonCode,
    message: string,
    readonly category: "validation" | "timeout" | "operation-failed" = "validation",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "DiagnosticError";
  }
}

export class FailureDiagnostics {
  readonly runId = randomUUID();
  private readonly started = Date.now();
  private stageStarted = this.started;
  private stageOrderIndex?: number;
  private stage: FailureStage = "list";
  private reason: ReasonCode = "LIST_NAVIGATION_FAILED";
  private events: DiagnosticEvent[] = [];
  private timings: StageTiming[] = [];
  private selected: ReturnType<typeof summaryFacts>[] = [];
  private order?: ReturnType<typeof summaryFacts> & { orderIndex?: number };
  private items: ReturnType<typeof itemFacts>[] = [];
  private adjustments: ReturnType<typeof adjustmentFacts>[] = [];
  private extractionSource?: string;
  private orderTotalSource?: FailureReport["orderTotalSource"];
  private itemCount = 0;
  private adjustmentCount = 0;
  private lineIndex?: number;
  private adjustmentIndex?: number;
  private reconciliation?: Reconciliation;
  private pagesScanned = 0;
  private chromiumVersion?: string;
  private observedPage?: Page;
  private navigationEvents: NavigationEvidence[] = [];
  private detailTotal?: FatalEvidence["detailTotal"];
  private comparison?: FatalEvidence["comparison"];
  private retail?: FailureReport["retail"];

  observePage(page: Page): void {
    this.observedPage = page;
  }

  navigation(event: NavigationEvidence["event"], url: string, status?: number): void {
    if (this.navigationEvents.length >= 24) this.navigationEvents.shift();
    this.navigationEvents.push({ event, route: diagnosticRoute(url), status });
  }

  grandTotal(evidence: NonNullable<FatalEvidence["detailTotal"]>): void {
    this.detailTotal = { ...this.detailTotal, ...evidence };
  }

  compare(evidence: NonNullable<FatalEvidence["comparison"]>): void {
    this.comparison = evidence;
  }

  recordRetail(evidence: NonNullable<FailureReport["retail"]>): void {
    this.retail = evidence;
    this.lineIndex = evidence.rowIndex;
  }

  clearNavigation(): void {
    this.navigationEvents = [];
  }

  at(stage: FailureStage, reason: ReasonCode): void {
    if (this.timings.length >= MAX_EVENTS - 1) this.timings.shift();
    this.timings.push({
      stage: this.stage,
      durationMs: Math.max(0, Date.now() - this.stageStarted),
      orderIndex: this.stageOrderIndex,
    });
    this.stage = stage;
    this.reason = reason;
    this.stageStarted = Date.now();
    this.stageOrderIndex = this.order?.orderIndex;
  }
  note(
    stage: FailureStage,
    reason: ReasonCode,
    count?: number,
    strategyIndex?: number,
  ): void {
    if (this.events.length >= MAX_EVENTS) this.events.shift();
    this.events.push({
      stage,
      reason,
      elapsedMs: Math.max(0, Date.now() - this.started),
      orderIndex: this.order?.orderIndex,
      strategyIndex,
      count:
        Number.isSafeInteger(count) && (count as number) >= 0
          ? count
          : undefined,
    });
  }
  noteFailure(stage: FailureStage, reason: ReasonCode, error: unknown): void {
    this.note(stage, reason);
    this.events[this.events.length - 1].category = category(error, false);
  }
  nowParserFailure(
    reason: (typeof NOW_PARSER_FAILURES)[number],
    lineIndex: number,
  ): void {
    if (
      !NOW_PARSER_FAILURES.includes(reason) ||
      !Number.isSafeInteger(lineIndex) ||
      lineIndex < 0 ||
      lineIndex > 99
    )
      return;
    this.item(lineIndex);
    this.note("items", reason);
    this.events[this.events.length - 1].lineIndex = lineIndex;
  }
  walletFundingExcluded(count: number): void {
    if (!Number.isSafeInteger(count) || count < 1) return;
    this.note("list", "LIST_WALLET_FUNDING_EXCLUDED", count);
    // Excluded funding records have no merchandise-order index or facts.
    this.events[this.events.length - 1].orderIndex = undefined;
  }
  listAudit(
    reason:
      | "LIST_DIGITAL_UPGRADE_EXCLUDED"
      | "LIST_FLIGHT_BOOKING_EXCLUDED"
      | "LIST_CREDIT_CARD_BILL_PAYMENT_EXCLUDED"
      | "LIST_ORDER_UNRESOLVED",
    count: number,
  ): void {
    if (!Number.isSafeInteger(count) || count < 1) return;
    this.note("list", reason, count);
    this.events[this.events.length - 1].orderIndex = undefined;
  }
  browserVersion(version: string | undefined): void {
    if (version && /^\d+(?:\.\d+){1,3}$/.test(version))
      this.chromiumVersion = version;
  }
  listed(orders: SummaryFacts[], pagesScanned: number): void {
    this.selected = orders.slice(0, 50).map(summaryFacts);
    this.pagesScanned =
      Number.isSafeInteger(pagesScanned) && pagesScanned >= 0
        ? pagesScanned
        : 0;
  }
  select(summary: SummaryFacts, orderIndex: number): void {
    this.order = { ...summaryFacts(summary), orderIndex };
    this.resetOrderEvidence();
    this.captureItems(summary.cancelledItems ?? []);
  }
  /** Owner-local candidate attribution only; never grants a merchandise index. */
  listCandidate(summary?: Pick<SummaryFacts, "orderId" | "orderDate">): void {
    this.order = summary ? summaryFacts(summary) : undefined;
    this.stageOrderIndex = undefined;
    this.resetOrderEvidence();
  }
  private resetOrderEvidence(): void {
    this.captureItems([]);
    this.captureAdjustments([]);
    this.extractionSource = undefined;
    this.orderTotalSource = undefined;
    this.lineIndex = undefined;
    this.adjustmentIndex = undefined;
    this.reconciliation = undefined;
    this.detailTotal = undefined;
    this.comparison = undefined;
    this.retail = undefined;
  }
  captureItems(items: ItemFacts[]): void {
    this.itemCount = items.length;
    this.items = items.slice(0, MAX_LINES).map(itemFacts);
  }
  captureAdjustments(adjustments: AdjustmentFacts[]): void {
    this.adjustmentCount = adjustments.length;
    this.adjustments = adjustments.slice(0, MAX_LINES).map(adjustmentFacts);
  }
  provenance(extractionSource: string): void {
    this.extractionSource = source(extractionSource);
  }
  detail(detail: DetailFacts): void {
    this.captureItems(detail.items);
    this.captureAdjustments(detail.adjustments);
    this.extractionSource = source(detail.extractionSource);
    if (detail.orderTotalSource === "order-detail-grand-total" || detail.orderTotalSource === "amazon-now-you-pay") {
      this.orderTotalSource = detail.orderTotalSource;
      this.authoritativeTotal(detail.orderTotal);
    }
  }
  authoritativeTotal(total: MoneyFact): void {
    const amount = paise(total);
    if (amount === undefined || !this.order) return;
    if (this.order.orderTotalPaise !== undefined && this.order.orderTotalPaise !== amount)
      this.note("detail", "LIST_DETAIL_TOTAL_DIFFER");
    this.order.orderTotalPaise = amount;
  }
  item(index: number): void {
    this.lineIndex = index;
  }
  adjustment(index: number): void {
    this.adjustmentIndex = index;
  }
  reconcile(
    itemsPaise: number,
    adjustmentsPaise: number,
    expectedPaise: number,
  ): void {
    this.at("reconciliation", "TOTAL_MISMATCH");
    this.reconciliation = {
      itemsPaise,
      adjustmentsPaise,
      expectedPaise,
      actualPaise: itemsPaise + adjustmentsPaise,
      differencePaise: itemsPaise + adjustmentsPaise - expectedPaise,
      tolerancePaise: 1,
    };
  }
  /** Translate only known technical shapes. Never retain or forward the message. */
  readonly itemDiagnostics = (message: string): void => {
    const strategy =
      /^Strategy([0-5]) \([^\n]*\) (found (\d+) items|returned no items|failed:)/.exec(
        message,
      );
    const started = /^Trying Strategy([0-5]) \([^\n]*\)\.\.\.$/.exec(message);
    const containers = /^Data components: Found (\d+) item containers$/.exec(
      message,
    );
    const stage = this.stage === "invoice" ? "invoice" : "items";
    if (started)
      this.note(stage, "STRATEGY_STARTED", undefined, Number(started[1]));
    else if (strategy)
      this.note(
        stage,
        strategy[2].startsWith("found")
          ? "STRATEGY_FOUND"
          : strategy[2].startsWith("failed")
            ? "STRATEGY_FAILED"
            : "STRATEGY_EMPTY",
        strategy[3] ? Number(strategy[3]) : undefined,
        Number(strategy[1]),
      );
    else if (containers)
      this.note(stage, "ITEM_CONTAINERS", Number(containers[1]));
    else if (
      /^(?:Data components: Error extracting item:|Strategy[0-5]: Error:)/.test(
        message,
      )
    )
      this.note(stage, "ITEM_ROW_FAILED");
    else if (
      message.startsWith("Data components: Skipping ambiguous container")
    )
      this.note(stage, "ITEM_SHAPE_AMBIGUOUS");
  };
  async fatalReport(error: unknown, phase: FatalPhase, authenticationRequired = false): Promise<FailureReport> {
    // Freeze the causal exception and checkpoint before probing DOM or closing Chromium.
    const exceptions = captureExceptions(error);
    const report = this.report(error, authenticationRequired);
    const fatal: FatalEvidence = {
      phase: this.stage === "output" ? "output" : phase, checkpoint: this.reason, checkpointStage: this.stage, exceptions,
      navigation: [...this.navigationEvents],
      detailTotal: this.detailTotal,
      comparison: this.comparison,
      producerReason: error instanceof ResilientExportError ? error.reason : undefined,
    };
    const discovery = discoveryDiagnosticSchema.safeParse(getDiscoveryDiagnostic(error));
    const retailEvidence = this.retail ??
      (error instanceof ResilientExportError ? getResilientRetailDiagnostic(error) : undefined);
    const retail = resilientRetailDiagnosticSchema.safeParse(retailEvidence);
    report.discovery = discovery.data;
    report.retail = retail.data;
    report.evidenceOmitted = (getDiscoveryDiagnostic(error) !== undefined && !discovery.success) ||
      (retailEvidence !== undefined && !retail.success) || undefined;
    const page = this.observedPage;
    if (page && phase !== "output" && phase !== "shutdown") {
      try {
        const route = diagnosticRoute(page.url());
        const evidence = await page.locator("body").evaluate(root => {
          const count = (selector: string): number => Math.min(1000, root.querySelectorAll(selector).length);
          const names = root.querySelectorAll(
            '[data-component="purchasedItems"] [data-component="itemTitle"], ' +
            '[data-component="purchasedItems"] a[href*="/dp/"], ' +
            '[data-component="purchasedItems"] a[href*="/gp/product/"], [role="dialog"] [data-component="itemTitle"]',
          );
          return {
            orderCards: count(".js-order-card, .order-card"),
            grandTotalRegions: count("#od-subtotals"),
            grandTotalLabels: Array.from(root.querySelectorAll("#od-subtotals span, #od-subtotals th, #od-subtotals td"))
              .slice(0, 1000).filter(node => !node.children.length && /^Grand Total\s*:?$/i.test(node.textContent?.trim() ?? "")).length,
            purchasedItems: count('[data-component="purchasedItems"]'),
            authControls: count('#signInSubmit,#ap_email,#ap_password,#auth-mfa-otpcode,#captchacharacters'),
            names: Array.from(names).slice(0, 12).map(node => (node.textContent ?? "").trim().slice(0, 301)),
            namesCount: Math.min(names.length, 1000),
          };
        }, undefined, { timeout: 750 });
        const { names, namesCount, ...counts } = evidence;
        const safeNames = names.map(safeDiagnosticTitle);
        fatal.dom = {
          route, ...counts, productNames: [...new Set(safeNames.filter((name): name is string => !!name))],
          productNamesOmitted: namesCount - safeNames.filter(Boolean).length,
        };
      } catch {
        fatal.domUnavailable = true;
      }
    }
    const parsedFatal = fatalEvidenceSchema.safeParse(fatal);
    report.fatal = parsedFatal.success ? parsedFatal.data : {
      phase: fatal.phase, checkpoint: fatal.checkpoint, checkpointStage: fatal.checkpointStage,
      exceptions, navigation: [],
    };
    report.evidenceOmitted ||= !parsedFatal.success || undefined;
    if (failureReportSchema.safeParse(report).success) return report;

    // An invalid optional field must not erase the exception or valid evidence.
    const fallback = new FailureDiagnostics().report(error, authenticationRequired);
    const fields = failureReportSchema.shape;
    return {
      ...fallback,
      runId: report.runId,
      timestamp: report.timestamp,
      failure: report.failure,
      order: fields.order.safeParse(report.order).data,
      items: fields.items.safeParse(report.items).data ?? [],
      adjustments: fields.adjustments.safeParse(report.adjustments).data ?? [],
      reconciliation: fields.reconciliation.safeParse(report.reconciliation).data,
      fatal: report.fatal,
      discovery: report.discovery,
      retail: report.retail,
      truncated: true,
      evidenceOmitted: true,
    };
  }

  pendingReport(reason: OrderLocalReason): FailureReport {
    const error = reason === "RETAIL_ITEM_FACTS_UNVERIFIED"
      ? new DiagnosticError("items", "ITEM_EXTRACTION_FAILED", reason)
      : new DiagnosticError(this.stage, this.reason, reason);
    const retail = resilientRetailDiagnosticSchema.safeParse(this.retail);
    const pending = pendingEvidenceSchema.parse({
      reason, navigation: this.navigationEvents, detailTotal: this.detailTotal,
    });
    return {
      ...this.report(error), pending, retail: retail.data,
      evidenceOmitted: this.retail !== undefined && !retail.success || undefined,
    };
  }

  report(error: unknown, authenticationRequired = false): FailureReport {
    const stage = error instanceof DiagnosticError ? error.stage : this.stage;
    const reason = authenticationRequired
      ? "AUTHENTICATION_REQUIRED"
      : error instanceof DiagnosticError
        ? error.reason
        : this.reason;
    return {
      schemaVersion: 1,
      runId: this.runId,
      timestamp: new Date().toISOString(),
      failure: {
        stage,
        reason,
        category: category(error, authenticationRequired),
      },
      runtime: {
        node: process.version,
        playwright: playwrightVersion,
        chromium: this.chromiumVersion,
      },
      counts: {
        pagesScanned: this.pagesScanned,
        selectedOrders: this.selected.length,
        items: this.itemCount,
        adjustments: this.adjustmentCount,
      },
      selectedOrders: this.selected,
      order: this.order,
      lineIndex: this.lineIndex,
      adjustmentIndex: this.adjustmentIndex,
      items: this.items,
      adjustments: this.adjustments,
      extractionSource: this.extractionSource,
      orderTotalSource: this.orderTotalSource,
      reconciliation: this.reconciliation,
      events: [...this.events],
      timings: [
        ...this.timings,
        {
          stage: this.stage,
          durationMs: Math.max(0, Date.now() - this.stageStarted),
          orderIndex: this.stageOrderIndex,
        },
      ],
      truncated:
        this.events.length >= MAX_EVENTS ||
        this.timings.length >= MAX_EVENTS - 1 ||
        this.itemCount > MAX_LINES ||
        this.adjustmentCount > MAX_LINES,
    };
  }
}

/** No raw exception interpolation, even for an Error with a hostile message/stack. */
export function safeFailureMessage(report: FailureReport): string {
  return `Amazon export failed: stage=${report.failure.stage}; code=${report.failure.reason}. See owner-local failure reports (README).`;
}

async function statEntry(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function privateDirectory(directory: string): Promise<string> {
  const absolute = resolve(directory);
  // Refuse symlinks/reparse links and any directory nested within a Git checkout.
  let cursor = absolute;
  for (;;) {
    const info = await statEntry(cursor);
    if (info?.isSymbolicLink() || (info && !info.isDirectory()))
      throw new Error("Unsafe diagnostic directory.");
    const gitMarker = await statEntry(join(cursor, ".git"));
    // Some sandboxes reserve empty .git directories. A Git directory requires
    // HEAD; a .git file/link can point to another worktree and is rejected.
    const gitHead = gitMarker?.isDirectory()
      ? await statEntry(join(cursor, ".git", "HEAD"))
      : undefined;
    const bareHead = !gitMarker
      ? await statEntry(join(cursor, "HEAD"))
      : undefined;
    const bareObjects = bareHead?.isFile()
      ? await statEntry(join(cursor, "objects"))
      : undefined;
    if (
      (gitMarker && (!gitMarker.isDirectory() || gitHead)) ||
      bareObjects?.isDirectory()
    )
      throw new Error("Diagnostic directory must be outside repositories.");
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  await mkdir(absolute, { recursive: true, mode: 0o700 });
  if ((await realpath(absolute)) !== absolute)
    throw new Error("Unsafe diagnostic directory.");
  const info = await lstat(absolute);
  if (process.platform === "win32") {
    // POSIX modes do not restrict Windows ACLs. Replace the directory ACL with
    // the current user's SID only; children inherit it. Paths are data, not code.
    // A PowerShell 7 -> Node parent can pass Core modules in PSModulePath.
    // Import this Desktop child's built-in module explicitly, failing closed.
    // Rethrow module errors so a script-module failure cannot resume at ACL work.
    // Persist only our modified owner/DACL. Set-Acl copies auditing too and can
    // require SeSecurityPrivilege when this directory is already protected.
    await promisify(execFile)(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        'try { Import-Module (Join-Path $PSHOME "Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1") -ErrorAction Stop } catch { throw }; $u=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; $a=New-Object System.Security.AccessControl.DirectorySecurity; $a.SetOwner($u); $a.SetAccessRuleProtection($true,$false); $r=New-Object System.Security.AccessControl.FileSystemAccessRule($u,"FullControl","ContainerInherit,ObjectInherit","None","Allow"); $a.AddAccessRule($r); try { [System.IO.Directory]::SetAccessControl($env:AMAZON_DIAGNOSTIC_ACL_PATH,$a) } catch { throw }',
      ],
      {
        env: { ...process.env, AMAZON_DIAGNOSTIC_ACL_PATH: absolute },
        timeout: 10000,
        windowsHide: true,
      },
    );
  } else {
    if (info.uid !== process.getuid?.())
      throw new Error("Diagnostic directory has another owner.");
    await chmod(absolute, 0o700);
  }
  return absolute;
}

async function cleanupDirectory(
  directory: string,
  now: number,
  enforceCapacity: boolean,
): Promise<void> {
  const retained: Array<{ name: string; time: number; size: number }> = [];
  for (const name of await readdir(directory)) {
    const match = REPORT_NAME.exec(name);
    if (!match) continue;
    const path = join(directory, name);
    const info = await lstat(path);
    // Never follow or remove links, subdirectories, or files owned by another user.
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      (process.platform !== "win32" && info.uid !== process.getuid?.())
    )
      continue;
    const time = Number(match[1]);
    if (
      time <= now - RETENTION_MS ||
      info.size > MAX_REPORT_BYTES ||
      (name.endsWith(".tmp") && info.mtimeMs < now - 60 * 60 * 1000)
    )
      await unlink(path);
    else retained.push({ name, time, size: info.size });
  }
  if (!enforceCapacity) return;
  retained.sort((a, b) => b.time - a.time || b.name.localeCompare(a.name));
  for (const entry of retained.slice(MAX_REPORTS))
    await unlink(join(directory, entry.name));
}

export async function cleanupFailureReports(
  directory = DIAGNOSTIC_DIRECTORY,
  now = Date.now(),
): Promise<void> {
  await cleanupDirectory(await privateDirectory(directory), now, true);
}

export async function writeFailureReport(
  report: unknown,
  directory = DIAGNOSTIC_DIRECTORY,
  now = Date.now(),
): Promise<void> {
  let bounded: FailureReport;
  try {
    bounded = failureReportSchema.parse(report);
  } catch {
    // Zod errors may include attacker-controlled keys/values. Never expose them.
    throw new Error("Diagnostic report failed safety validation.");
  }
  let serialized = `${JSON.stringify(bounded, null, 2)}\n`;
  while (Buffer.byteLength(serialized, "utf8") > MAX_REPORT_BYTES) {
    bounded.truncated = true;
    bounded.events = bounded.events.slice(
      -Math.floor(bounded.events.length / 2),
    );
    bounded.timings = bounded.timings.slice(
      -Math.floor(bounded.timings.length / 2),
    );
    bounded.items =
      bounded.items.length > 1
        ? [
            bounded.items.find(
              (item) => item.lineIndex === bounded.lineIndex,
            ) ?? bounded.items[0],
          ]
        : bounded.items;
    bounded.adjustments =
      bounded.adjustments.length > 1
        ? [
            bounded.adjustments.find(
              (item) => item.adjustmentIndex === bounded.adjustmentIndex,
            ) ?? bounded.adjustments[0],
          ]
        : bounded.adjustments;
    serialized = `${JSON.stringify(bounded, null, 2)}\n`;
    if (
      bounded.events.length <= 1 &&
      bounded.timings.length <= 1 &&
      Buffer.byteLength(serialized, "utf8") > MAX_REPORT_BYTES
    )
      throw new Error("Diagnostic report exceeds size bound.");
  }
  await persistFailureReport(serialized, directory, now);
}

/** Resilient retail failures have a separate minimal report shape. */
export async function writeResilientRetailDiagnostic(
  diagnostic: unknown,
  directory = DIAGNOSTIC_DIRECTORY,
  now = Date.now(),
): Promise<void> {
  const parsed = resilientRetailDiagnosticSchema.safeParse(diagnostic);
  if (!parsed.success)
    throw new Error("Diagnostic report failed safety validation.");
  const serialized = `${JSON.stringify(parsed.data, null, 2)}\n`;
  await persistFailureReport(serialized, directory, now);
}

export async function writeDiscoveryDiagnostic(
  diagnostic: unknown,
  directory = DIAGNOSTIC_DIRECTORY,
  now = Date.now(),
): Promise<void> {
  const parsed = discoveryDiagnosticSchema.safeParse(diagnostic);
  if (!parsed.success)
    throw new Error("Diagnostic report failed safety validation.");
  await persistFailureReport(`${JSON.stringify(parsed.data, null, 2)}\n`, directory, now);
}

async function persistFailureReport(
  serialized: string,
  directory: string,
  now: number,
): Promise<void> {
  const root = await privateDirectory(directory);
  // Expiry/invalid-file cleanup is safe before publication. Valid reports must
  // not be evicted until the replacement has been atomically published.
  await cleanupDirectory(root, now, false);
  const output = join(root, `failure-${now}-${randomUUID()}.json`);
  const temporary = `${output}.tmp`;
  try {
    const file = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      await file.writeFile(serialized, "utf8");
    } finally {
      await file.close();
    }
    await rename(temporary, output);
    await cleanupDirectory(root, now, true);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}
