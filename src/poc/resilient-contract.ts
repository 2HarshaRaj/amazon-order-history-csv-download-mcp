import { lstat, rename, rm, writeFile } from "fs/promises";
import { randomUUID } from "crypto";
import { basename, dirname } from "path";
import { z } from "zod/v4";
import { privateDirectory, safeDiagnosticTitle } from "./failure-diagnostics";
import type { JsonOrder } from "./export-json";
import { NOW_LINE_TOTAL_ONLY } from "./now-line-total";
import {
  amazonUrl,
  COVERAGE_ENDS,
  discoveryFilterForWindow,
  EXCLUSION_REASONS,
  hasOrderIdentity,
  MAX_RESILIENT_ORDERS,
  MAX_RESILIENT_PAGES,
  ORDER_LOCAL_REASONS,
  ResilientExportError,
} from "./resilient-proof";

export const RESILIENT_KIND = "amazon-in-resilient-export";
export const RESILIENT_VERSION = 3;
export const RESILIENT_DIRECTORY = "amazon-resilient-results";
export const BATCH_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ID =
  /^(?:\d{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const ANY_ID =
  /^(?:D01-\d{7}-\d{7}|\d{3}-\d{7}-\d{7}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/;
const MAX_PAGE_RECORDS = 100;
const MAX_RECORDS = MAX_RESILIENT_PAGES * MAX_PAGE_RECORDS;
const NOW_PATHS = [
  "/uff/your-account/order-details",
  "/tez/browse/orderTracking",
];
const CONVENTIONAL = "/gp/your-account/order-details";
const quantity = z.number().int().positive().safe();
const index = z.number().int().min(0).max(99);
const count = z.number().int().min(0).max(MAX_RECORDS);
const id = z.string().regex(ID);
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const parsed = new Date(value + "T00:00:00Z");
    return (
      Number.isFinite(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  });
const money = z
  .number()
  .finite()
  .refine((value) => Number.isSafeInteger(Math.round(value * 100)));
const nonnegative = money.refine((value) => value >= 0);
const inr = z.literal("INR");
const safeTitle = z
  .string()
  .refine(
    (value) =>
      safeDiagnosticTitle(value) !== undefined &&
      !/\b(?:voucher|redemption|claim|gift card|recharge)\s+(?:code|id|pin)\s*[:#]\s*\S|\b(?:payment|transaction)\s*(?:reference|id)\b/i.test(
        value,
      ),
  );
const identity = z.object({ orderId: id, orderDate: date }).strict();
const orderSchema = identity
  .extend({
    orderTotal: nonnegative.nullable(),
    currency: inr,
    status: z.literal("cancelled").optional(),
    orderUrl: z.string().max(250),
    extractedAt: z.string().datetime(),
    items: z
      .array(
        z
          .object({
            lineIndex: index,
            asin: z.string().regex(/^(?:[A-Z0-9]{10})?$/),
            productName: safeTitle,
            quantity,
            unitPrice: nonnegative.nullable(),
            itemTotal: nonnegative.nullable(),
            currency: inr,
            extractionSource: z.enum([
              "order-detail",
              "invoice-safe-fallback",
              "cancelled-order-list",
              "amazon-now-order-details",
              NOW_LINE_TOTAL_ONLY,
            ]),
          })
          .strict(),
      )
      .min(1)
      .max(100),
    adjustments: z
      .array(
        z
          .object({
            adjustmentIndex: index,
            type: z.enum([
              "shipping",
              "marketplace_fee",
              "discount",
              "promotion",
              "tax",
              "gift_wrap",
              "other",
            ]),
            label: safeTitle,
            amount: money,
            currency: inr,
            extractionSource: z.enum([
              "order-detail-summary",
              "amazon-now-bill-summary",
            ]),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();

const resultSchema = z
  .object({
    kind: z.literal(RESILIENT_KIND),
    schemaVersion: z.literal(RESILIENT_VERSION),
    batchId: z.string().regex(BATCH_ID),
    disposition: z.enum(["complete", "partial"]),
    window: z.object({ startDate: date, endDate: date }).strict(),
    coverage: z
      .object({
        filter: z.union([
          z.literal("last30"),
          z.string().regex(/^year-\d{4}$/),
        ]),
        discoveryDate: date,
        termination: z.enum(COVERAGE_ENDS),
        pagesScanned: z.number().int().min(1).max(MAX_RESILIENT_PAGES),
        pageLimit: z.literal(MAX_RESILIENT_PAGES),
        orderLimit: z.number().int().min(1).max(MAX_RESILIENT_ORDERS),
        pages: z
          .array(
            z
              .object({
                page: z.number().int().min(1).max(MAX_RESILIENT_PAGES),
                records: z.number().int().min(0).max(MAX_PAGE_RECORDS),
                cursor: z
                  .object({
                    kind: z.enum(["page", "startIndex"]),
                    value: z.number().int().min(1).max(200),
                  })
                  .strict()
                  .nullable(),
              })
              .strict(),
          )
          .min(1)
          .max(MAX_RESILIENT_PAGES),
        declaredCount: count.nullable(),
        observedCount: count,
        outsideWindowCount: count,
      })
      .strict(),
    selected: z.array(identity).max(MAX_RESILIENT_ORDERS - 1),
    exclusions: z
      .array(
        z
          .object({
            orderId: z.string().regex(ANY_ID),
            orderDate: date,
            reason: z.enum(EXCLUSION_REASONS),
          })
          .strict(),
      )
      .max(MAX_RECORDS),
    outcomes: z
      .array(
        z.discriminatedUnion("status", [
          identity
            .extend({ status: z.literal("verified"), order: orderSchema })
            .strict(),
          identity
            .extend({
              status: z.literal("unresolved"),
              scope: z.literal("order"),
              reason: z.enum(ORDER_LOCAL_REASONS),
            })
            .strict(),
        ]),
      )
      .max(MAX_RESILIENT_ORDERS - 1),
    counts: z
      .object({
        selected: count,
        verified: count,
        unresolved: count,
        excluded: count,
        walletFunding: count,
        alexaPlusUpgrade: count,
        flightBooking: count,
        creditCardBillPayment: count,
      })
      .strict(),
  })
  .strict();

export type ResilientResult = z.infer<typeof resultSchema>;
export type ResilientOutcome = ResilientResult["outcomes"][number];

function invalid(): never {
  throw new ResilientExportError("RESULT_INVALID");
}

export function isBoundOutput(output: string, batchId: string): boolean {
  return (
    basename(dirname(output)) === RESILIENT_DIRECTORY &&
    basename(output) === batchId + ".json"
  );
}

export function canonicalOrderUrl(order: JsonOrder): string {
  const url = amazonUrl(order.orderUrl);
  const now = order.items.some(
    (item) =>
      item.extractionSource === "amazon-now-order-details" ||
      item.extractionSource === NOW_LINE_TOTAL_ONLY,
  );
  if (
    !url ||
    !hasOrderIdentity(url, order.orderId) ||
    (now ? !NOW_PATHS.includes(url.pathname) : url.pathname !== CONVENTIONAL)
  )
    return invalid();
  return (
    "https://www.amazon.in" +
    url.pathname +
    "?orderID=" +
    encodeURIComponent(order.orderId)
  );
}

export function validateVerifiedOrder(
  order: JsonOrder,
): z.infer<typeof orderSchema> {
  const parsed = orderSchema.safeParse({
    ...order,
    orderUrl: canonicalOrderUrl(order),
  });
  if (!parsed.success || !validOrder(parsed.data)) return invalid();
  return parsed.data;
}

function validOrder(order: z.infer<typeof orderSchema>): boolean {
  if (
    order.items.some((item, i) => item.lineIndex !== i) ||
    order.adjustments.some(
      (adjustment, i) => adjustment.adjustmentIndex !== i,
    ) ||
    canonicalOrderUrl(order) !== order.orderUrl
  )
    return false;
  const sources = new Set(order.items.map((item) => item.extractionSource));
  const now =
    sources.has("amazon-now-order-details") || sources.has(NOW_LINE_TOTAL_ONLY);
  if (now && order.status === "cancelled") return false;
  if (order.orderTotal === null)
    return (
      order.status === "cancelled" &&
      sources.size === 1 &&
      sources.has("cancelled-order-list") &&
      order.adjustments.length === 0 &&
      order.items.every(
        (item) => item.unitPrice === null && item.itemTotal === null,
      )
    );
  if (
    sources.has("cancelled-order-list") ||
    (now
      ? [...sources].some(
          (s) => s !== "amazon-now-order-details" && s !== NOW_LINE_TOTAL_ONLY,
        )
      : sources.size !== 1) ||
    order.adjustments.some(
      (a) =>
        a.extractionSource !==
        (now ? "amazon-now-bill-summary" : "order-detail-summary"),
    ) ||
    order.items.some(
      (item) =>
        item.itemTotal === null ||
        (item.extractionSource === NOW_LINE_TOTAL_ONLY
          ? item.unitPrice !== null ||
            item.quantity <= 1 ||
            order.status === "cancelled" ||
            item.asin === ""
          : item.unitPrice === null),
    )
  )
    return false;
  const asPaise = (value: number): bigint => BigInt(Math.round(value * 100));
  const sum =
    order.items.reduce(
      (total, item) => total + asPaise(item.itemTotal ?? 0),
      0n,
    ) + order.adjustments.reduce((total, a) => total + asPaise(a.amount), 0n);
  const difference = sum - asPaise(order.orderTotal);
  return difference >= -1n && difference <= 1n;
}

export function validateResilientResult(
  input: unknown,
  expected: {
    batchId: string;
    startDate: string;
    endDate: string;
    maxOrders: number;
    discoveryDate: string;
  },
): ResilientResult {
  const parsed = resultSchema.safeParse(input);
  if (!parsed.success) return invalid();
  const result = parsed.data;
  const { window, coverage, counts, selected, exclusions, outcomes } = result;
  if (
    result.batchId !== expected.batchId ||
    window.startDate !== expected.startDate ||
    window.endDate !== expected.endDate ||
    coverage.orderLimit !== expected.maxOrders ||
    coverage.discoveryDate !== expected.discoveryDate ||
    window.startDate > window.endDate ||
    window.startDate.slice(0, 4) !== window.endDate.slice(0, 4) ||
    coverage.filter !==
      discoveryFilterForWindow(
        window.startDate,
        window.endDate,
        coverage.discoveryDate,
      )
  )
    return invalid();
  const recent = coverage.filter === "last30";
  const empty = coverage.observedCount === 0;
  if (
    (recent &&
      (coverage.termination !== "DISABLED_NEXT" ||
        coverage.declaredCount === null)) ||
    (!recent && (coverage.termination === "EMPTY_YEAR") !== empty) ||
    (empty && (coverage.declaredCount !== 0 || coverage.pagesScanned !== 1)) ||
    coverage.pagesScanned !== coverage.pages.length ||
    coverage.pages.some((p, i) => {
      if (p.page !== i + 1 || (p.records === 0) !== empty) return true;
      if (i === 0) return p.cursor !== null;
      const previous = coverage.pages[i - 1];
      if (
        !p.cursor ||
        (previous.cursor && previous.cursor.kind !== p.cursor.kind)
      )
        return true;
      return p.cursor.kind === "page"
        ? p.cursor.value !== i
        : recent ||
            p.cursor.value !== i * 10 ||
            previous.records !== 10 ||
            p.records > 10;
    }) ||
    coverage.pages.reduce((n, p) => n + p.records, 0) !==
      coverage.observedCount ||
    (coverage.declaredCount !== null &&
      coverage.declaredCount !== coverage.observedCount) ||
    (coverage.termination === "YEAR_COUNT" &&
      coverage.declaredCount === null) ||
    coverage.observedCount !==
      selected.length + exclusions.length + coverage.outsideWindowCount ||
    selected.length > coverage.orderLimit
  )
    return invalid();
  const all = [...selected, ...exclusions];
  if (
    new Set(all.map((entry) => entry.orderId.toLowerCase())).size !==
      all.length ||
    all.some(
      (entry) =>
        entry.orderDate < window.startDate || entry.orderDate > window.endDate,
    ) ||
    exclusions.some((entry) =>
      entry.reason === "ALEXA_PLUS_UPGRADE"
        ? !entry.orderId.startsWith("D01-")
        : !ID.test(entry.orderId) ||
          (entry.reason === "CREDIT_CARD_BILL_PAYMENT" &&
            !/^\d{3}-\d{7}-\d{7}$/.test(entry.orderId)),
    ) ||
    counts.alexaPlusUpgrade > 1
  )
    return invalid();
  const expectedDates = new Map(
    selected.map((entry) => [entry.orderId, entry.orderDate]),
  );
  const outcomeIds = new Set<string>();
  for (const outcome of outcomes) {
    if (
      outcomeIds.has(outcome.orderId) ||
      expectedDates.get(outcome.orderId) !== outcome.orderDate
    )
      return invalid();
    outcomeIds.add(outcome.orderId);
    if (
      outcome.status === "verified" &&
      (outcome.order.orderId !== outcome.orderId ||
        outcome.order.orderDate !== outcome.orderDate ||
        !validOrder(outcome.order))
    )
      return invalid();
  }
  if (outcomeIds.size !== selected.length) return invalid();
  const actualCounts = resultCounts(outcomes, exclusions);
  if (
    (Object.keys(actualCounts) as Array<keyof typeof counts>).some(
      (k) => actualCounts[k] !== counts[k],
    ) ||
    result.disposition !== (counts.unresolved ? "partial" : "complete")
  )
    return invalid();
  return result;
}

export function resultCounts(
  outcomes: ResilientOutcome[],
  exclusions: ResilientResult["exclusions"],
): ResilientResult["counts"] {
  const verified = outcomes.filter(
    (outcome) => outcome.status === "verified",
  ).length;
  return {
    selected: outcomes.length,
    verified,
    unresolved: outcomes.length - verified,
    excluded: exclusions.length,
    walletFunding: exclusions.filter((e) => e.reason === "WALLET_FUNDING")
      .length,
    alexaPlusUpgrade: exclusions.filter(
      (e) => e.reason === "ALEXA_PLUS_UPGRADE",
    ).length,
    flightBooking: exclusions.filter((e) => e.reason === "FLIGHT_BOOKING")
      .length,
    creditCardBillPayment: exclusions.filter((e) => e.reason === "CREDIT_CARD_BILL_PAYMENT")
      .length,
  };
}

export async function writeResilientResult(
  output: string,
  result: ResilientResult,
): Promise<void> {
  if (!isBoundOutput(output, result.batchId)) return invalid();
  const directory = await privateDirectory(dirname(output));
  if (dirname(output) !== directory) return invalid();
  const before = await lstat(output).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (
    before &&
    (!before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1 ||
      (process.platform !== "win32" && before.uid !== process.getuid?.()))
  )
    throw new ResilientExportError("OUTPUT_FAILED");
  const temporary = output + "." + process.pid + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(result, null, 2) + "\n", {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, output);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
