#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, Tool } from "@modelcontextprotocol/sdk/types.js";
import { chromium, BrowserContext, Locator, Page } from "playwright";
import { homedir } from "os";
import { join } from "path";

import { extractDataComponentItems, extractItems, ItemDiagnostics } from "../amazon/extractors/items";
import { getInvoiceUrl } from "../amazon/extractors/invoice";
import { extractAsinFromUrl } from "../core/types/item";
import { Money, parseMoney } from "../core/types/money";
import { OrderHeader } from "../core/types/order";

import { DiagnosticError, FailureDiagnostics } from "./failure-diagnostics";
import { extractDetailOrderTotal, extractHeaderOrderTotal } from "./order-total";
import { discoverNowLink, extractNowOrder } from "./amazon-now";
import { readResilientRetailItems, rejectConflictingDetailIdentity, RetailItemFactsError } from "./resilient-retail";
import { advanceList, type Cursor, inspectListCursor, isHfcUrl, listCursor, readCardEvidence, readPageEvidence } from "./resilient-discovery";
import { attachDiscoveryDiagnostic, discoveryFailure, enrichDiscoveryDiagnostic, type DiscoveryDiagnostic, type DiscoveryRejection } from "./resilient-discovery-diagnostics";
import { amazonUrl, type CoveredExclusion, currentAmazonDate, type DiscoveryCoverage, discoveryFilterForWindow, hasOrderIdentity, isChallengeUrl, MAX_RESILIENT_ORDERS, MAX_RESILIENT_PAGES, ResilientExportError, UnresolvedOrderError, withNavigationProof } from "./resilient-proof";
import { recordWalletCardDiagnostic } from "./wallet-card-diagnostics";
import { classifyWalletFundingCard } from "./wallet-card-classification";
import { listedOrderId } from "./order-identifiers";
import { verifyDigitalUpgrade } from "./digital-upgrade";
import { FlightBookingStatus, verifyFlightBookingCard } from "./flight-booking";
import { unverifiedCreditCardBill, verifyCreditCardBillPaymentCard } from "./credit-card-bill-payment";

const REGION = "in";
const DOMAIN = "amazon.in";
const CURRENCY = "INR";
export const BROWSER_DATA_DIR = join(homedir(), ".amazon-order-history-poc", "browser-data");
const ORDER_CARD_SELECTOR = ".js-order-card, .order-card, [class*=\"order-card\"]";
const RESILIENT_AUTH_SELECTOR =
  "#signInSubmit,#ap_email,#ap_password,#auth-mfa-otpcode,#captchacharacters,form[action*=validateCaptcha]";
const MAX_PAGES = 20;

let browserContext: BrowserContext | null = null;
let page: Page | null = null;

export interface CancelledOrderListItem {
  asin: string;
  productName: string;
  quantity: number;
}

export type MinimalOrder = {
  orderId: string;
  orderDate: string;
  orderDateKey: number;
  orderTotal?: ReturnType<typeof safeMoney>;
  status?: "cancelled";
  cancelledItems?: CancelledOrderListItem[];
  nowDetailUrl?: string;
  hfcDetailUrl?: string;
  fullCancellation?: boolean;
};

export type ListedOrder = Omit<MinimalOrder, "orderDateKey">;

export type AdjustmentType =
  | "shipping"
  | "marketplace_fee"
  | "discount"
  | "promotion"
  | "tax"
  | "gift_wrap"
  | "other";

export interface OrderAdjustment {
  type: AdjustmentType;
  label: string;
  amount: ReturnType<typeof safeMoney>;
  extractionSource: "order-detail-summary" | "amazon-now-bill-summary";
}

const STRUCTURAL_TOTAL_LABEL =
  /^(?:item(?:s|\(s\))?\s+subtotal|subtotal|order\s+total|grand\s+total|total)\s*:?$/i;
const PRIVATE_SUMMARY_LABEL =
  /(?:payment|card|bank|account|upi|cash|credit|debit|billing|gift[ -]?card|claim|recipient|address|phone|e-?mail|tracking|shipment|invoice|tax\s+id|gstin)/i;
const CASH_ON_DELIVERY_FEE_LABEL =
  /^cash\s*\/\s*pay\s+on\s+delivery\s+fee$/i;

function adjustmentType(label: string): AdjustmentType {
  if (CASH_ON_DELIVERY_FEE_LABEL.test(label)) return "other";
  if (/discount/i.test(label)) return "discount";
  if (/promotion|promo/i.test(label)) return "promotion";
  if (/shipping|delivery/i.test(label)) return "shipping";
  if (/marketplace\s+fee/i.test(label)) return "marketplace_fee";
  if (/tax|gst|vat/i.test(label)) return "tax";
  if (/gift\s*wrap/i.test(label)) return "gift_wrap";
  return "other";
}

/** Parse only label/amount rows already isolated inside the order-detail summary. */
export function parseOrderSummaryAdjustments(
  rows: string[],
  diagnostics?: FailureDiagnostics,
): OrderAdjustment[] {
  diagnostics?.at("adjustments", "ADJUSTMENT_AMOUNT_INVALID");
  const adjustments: OrderAdjustment[] = [];
  for (const [rowIndex, row] of rows.entries()) {
    diagnostics?.adjustment(rowIndex);
    const normalized = row.replace(/\u00a0/g, " ").trim();
    const match = /^([^\n:]{1,80})\s*:?\s*(?:\n|\s{2,})(.+)$/s.exec(normalized);
    if (!match) continue;
    const label = match[1].trim();
    if (
      STRUCTURAL_TOTAL_LABEL.test(label) ||
      (PRIVATE_SUMMARY_LABEL.test(label) &&
        !CASH_ON_DELIVERY_FEE_LABEL.test(label))
    )
      continue;

    const type = adjustmentType(label);
    const amountText = match[2].trim();
    const numeric = amountText.match(
      /^(-)?\s*(?:₹|INR\s*)\s*([\d,]+(?:\.\d{1,2})?)$/i,
    );
    if (!numeric) {
      throw new DiagnosticError(
        "adjustments",
        "ADJUSTMENT_AMOUNT_INVALID",
        "Order-summary adjustment validation failed.",
      );
    }
    const parsed = parseMoney(`₹${numeric[2]}`, CURRENCY);
    if (!parsed)
      throw new DiagnosticError(
        "adjustments",
        "ADJUSTMENT_AMOUNT_INVALID",
        "Order-summary adjustment validation failed.",
      );
    const reducesTotal =
      type === "discount" || type === "promotion" || numeric[1] === "-";
    const amount = {
      ...parsed,
      amount: reducesTotal ? -Math.abs(parsed.amount) : parsed.amount,
    };
    adjustments.push({
      type,
      label,
      amount: safeMoney(amount),
      extractionSource: "order-detail-summary",
    });
    diagnostics?.captureAdjustments(adjustments);
  }
  return adjustments;
}

async function extractOrderSummaryAdjustments(
  targetPage: Page,
  diagnostics?: FailureDiagnostics,
  failOnReadError = false,
): Promise<OrderAdjustment[]> {
  diagnostics?.at("adjustments", "ADJUSTMENT_READ_FAILED");
  const summary = targetPage.locator("#od-subtotals").first();
  if (
    (await summary.count().catch((error: unknown) => {
      if (failOnReadError) throw error;
      diagnostics?.noteFailure("adjustments", "ADJUSTMENT_READ_FAILED", error);
      return 0;
    })) === 0
  ) {
    diagnostics?.note("adjustments", "SUMMARY_SELECTOR_MISSING");
    return [];
  }
  const rows = await summary
    .locator(".a-row")
    .allInnerTexts()
    .catch((error: unknown) => {
      if (failOnReadError) throw error;
      diagnostics?.noteFailure("adjustments", "ADJUSTMENT_READ_FAILED", error);
      return [];
    });
  return parseOrderSummaryAdjustments(rows, diagnostics);
}

const MONTHS: Record<string, number> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

export function safeMoney(value: Money | undefined) {
  if (!value) return undefined;
  const formatted = new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: value.currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value.amount);
  return { amount: value.amount, currency: value.currency, formatted };
}

export function parseInputDate(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error(`Invalid date: ${value}. Use YYYY-MM-DD.`);
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(y, m - 1, d);
  if (check.getFullYear() !== y || check.getMonth() !== m - 1 || check.getDate() !== d) {
    throw new Error(`Invalid date: ${value}. Use YYYY-MM-DD.`);
  }
  return y * 10000 + m * 100 + d;
}

function datePartsToKey(year: number, month: number, day: number): number {
  return year * 10000 + month * 100 + day;
}

function keyToIso(key: number): string {
  const year = Math.trunc(key / 10000);
  const month = Math.trunc((key % 10000) / 100);
  const day = key % 100;
  return `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day.toString().padStart(2, "0")}`;
}

function parseOrderDateFromText(text: string): number | null {
  const dayFirst = text.match(
    /(?:Order placed|ORDER PLACED)\s*\n?\s*(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})/i,
  );
  if (dayFirst) {
    const month = MONTHS[dayFirst[2].toLowerCase()];
    return datePartsToKey(Number(dayFirst[3]), month, Number(dayFirst[1]));
  }

  const monthFirst = text.match(
    /(?:Order placed|ORDER PLACED)\s*\n?\s*(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),?\s+(\d{4})/i,
  );
  if (monthFirst) {
    const month = MONTHS[monthFirst[1].toLowerCase()];
    return datePartsToKey(Number(monthFirst[3]), month, Number(monthFirst[2]));
  }

  return null;
}

function parseOrderIdFromText(text: string): string | null {
  return listedOrderId(text) ?? null;
}

async function extractCancelledOrderListItems(
  card: Locator,
): Promise<CancelledOrderListItem[]> {
  const links = await card
    .locator('a[href*="/dp/"], a[href*="/gp/product/"]')
    .all();
  const dedupe = new Map<string, CancelledOrderListItem>();

  for (const link of links) {
    const productName = (await link.innerText().catch(() => "")).trim();
    const href = await link.getAttribute("href").catch(() => null);
    if (!productName || !href) continue;

    const asin = extractAsinFromUrl(href);
    if (!asin || dedupe.has(asin)) continue;

    const row = link.locator(
      "xpath=ancestor::*[contains(@class, 'a-fixed-left-grid')][1]",
    );
    const rowText = await row.innerText().catch(() => "");
    const quantityText = rowText.match(/\b(?:qty|quantity)\s*:?\s*(\d+)\b/i);
    const quantity = quantityText ? Number(quantityText[1]) : 1;
    if (!Number.isInteger(quantity) || quantity < 1) continue;

    dedupe.set(asin, { asin, productName, quantity });
  }

  return [...dedupe.values()];
}

async function getBrowserContext(
  diagnostics?: FailureDiagnostics,
): Promise<BrowserContext> {
  if (!browserContext) {
    diagnostics?.at("browser", "BROWSER_OPEN_FAILED");
    browserContext = await chromium.launchPersistentContext(BROWSER_DATA_DIR, {
      headless: false,
      viewport: { width: 1280, height: 800 },
    });
    browserContext.on("close", () => {
      browserContext = null;
      page = null;
    });
  }
  diagnostics?.browserVersion(browserContext.browser()?.version());
  return browserContext;
}

async function getPage(diagnostics?: FailureDiagnostics): Promise<Page> {
  diagnostics?.at("browser", "BROWSER_OPEN_FAILED");
  const context = await getBrowserContext(diagnostics);
  if (!page || page.isClosed()) {
    const pages = context.pages();
    page = pages[0] || (await context.newPage());
  }
  diagnostics?.observePage(page);
  return page;
}

async function isAuthenticated(targetPage: Page): Promise<boolean> {
  if (!targetPage.url().includes(DOMAIN)) {
    await targetPage.goto(`https://www.${DOMAIN}/gp/css/order-history`, {
      waitUntil: "domcontentloaded",
      timeout: 15000,
    });
  }

  if (isAuthenticationRedirect(targetPage.url())) {
    return false;
  }

  const signInControls = await targetPage
    .locator("#signInSubmit, #ap_email, #ap_password")
    .count()
    .catch(() => 0);
  return signInControls === 0;
}

export class AuthenticationRequiredError extends Error {
  constructor() {
    super("Amazon.in login required. Complete sign-in in the visible dedicated Chromium window, then retry.");
    this.name = "AuthenticationRequiredError";
  }
}

export function isAuthenticationRedirect(url: string): boolean {
  try {
    const pathname = new URL(url).pathname;
    return ["/ap/signin", "/ap/cvf"].some(
      (authPath) => pathname === authPath || pathname.startsWith(`${authPath}/`),
    );
  } catch {
    return false;
  }
}

async function requireAuthentication(targetPage: Page): Promise<void> {
  if (!(await isAuthenticated(targetPage))) {
    throw new AuthenticationRequiredError();
  }
}

async function requireResilientAuthentication(targetPage: Page, trace?: FailureDiagnostics): Promise<void> {
  trace?.at("browser", "AUTHENTICATION_REQUIRED");
  const url = amazonUrl(targetPage.url());
  if (!url) throw new ResilientExportError("ROUTE_UNSAFE");
  if (isChallengeUrl(url) || await targetPage.locator(RESILIENT_AUTH_SELECTOR).count())
    throw new AuthenticationRequiredError();
}

function directHeader(orderId: string): OrderHeader {
  return {
    id: orderId,
    orderId,
    date: null,
    total: parseMoney("0", CURRENCY),
    detailUrl: `https://www.${DOMAIN}/gp/your-account/order-details?orderID=${orderId}`,
    platform: "amazon",
    region: REGION,
  };
}

type ListedCardKind = {
  funding: boolean;
  digital?: "excluded" | "outside-window";
  flight?: "excluded" | "outside-window";
  flightRoute?: string;
  flightStatus?: FlightBookingStatus;
  bill?: "excluded" | "outside-window";
  date: number;
  amount?: number;
};

interface OrderPageSelection {
  startKey: number;
  endKey: number;
  orderOffset: number;
  maxOrders: number;
  previousOrders?: MinimalOrder[];
  cardKinds?: Map<string, ListedCardKind>;
  proof?: {
    year?: number;
    seen: Set<string>;
    exclusions: CoveredExclusion[];
    cardIndex?: number;
    orderId?: string;
  };
}

function assertMatchingListedFacts(
  previous: MinimalOrder,
  current: MinimalOrder,
): void {
  const amount = (order: MinimalOrder): number | undefined =>
    order.orderTotal === undefined ? undefined : Math.round(order.orderTotal.amount * 100);
  if (
    previous.orderDate !== current.orderDate ||
    previous.status !== current.status ||
    amount(previous) !== amount(current) ||
    previous.nowDetailUrl !== current.nowDetailUrl
  ) {
    throw new DiagnosticError(
      "list", "LIST_DUPLICATE_CONFLICT",
      "Duplicate order cards have conflicting facts.",
    );
  }
}

export async function parseCurrentOrderPage(
  targetPage: Page,
  diagnostics?: FailureDiagnostics,
  selection?: OrderPageSelection,
): Promise<MinimalOrder[]> {
  return (await readCurrentOrderPage(targetPage, diagnostics, selection)).orders;
}

async function readCurrentOrderPage(
  targetPage: Page,
  diagnostics?: FailureDiagnostics,
  selection?: OrderPageSelection,
): Promise<{ orders: MinimalOrder[]; dates: number[] }> {
  const cards = targetPage.locator(ORDER_CARD_SELECTOR);
  const count = await cards.count();
  const dedupe = new Map<string, MinimalOrder>();
  const known = new Map(selection?.previousOrders?.map((order) => [order.orderId, order]));
  const selectedIndexes = new Map(selection?.previousOrders?.map((order, index) => [order.orderId, index]));
  const previousCount = selectedIndexes.size;
  const cardKinds = selection?.cardKinds ?? new Map<string, ListedCardKind>();
  const dates: number[] = [];
  const proof = selection?.proof;
  function unresolved(
    predicate: DiscoveryRejection["predicate"],
    reason: "LIST_FACTS_MISSING" | "LIST_ORDER_UNRESOLVED" = "LIST_ORDER_UNRESOLVED",
    cause?: unknown,
  ): never {
    diagnostics?.listAudit("LIST_ORDER_UNRESOLVED", 1);
    const error = new DiagnosticError(
      "list",
      reason,
      "A visible order card could not be independently accounted for.",
      "validation",
      { cause },
    );
    throw proof ? attachDiscoveryDiagnostic(error, { phase: "card", predicate, listReason: reason }) : error;
  }

  for (let i = 0; i < count; i++) {
    if (proof) {
      proof.cardIndex = Math.min(i, 100000);
      proof.orderId = undefined;
    }
    const card = cards.nth(i);
    if (!(await card.isVisible())) {
      if (selection?.proof && await card.evaluate((el, selector) =>
        !el.parentElement?.closest(selector), ORDER_CARD_SELECTOR)) unresolved("CARD_HIDDEN");
      if (!selection?.proof) {
        // A hidden bill marker still requires proof. No hidden identity can satisfy it.
        await verifyCreditCardBillPaymentCard(card, undefined, ORDER_CARD_SELECTOR)
          .catch((error: unknown): never => {
            diagnostics?.listCandidate();
            diagnostics?.listAudit("LIST_ORDER_UNRESOLVED", 1);
            throw error;
          });
      }
      continue;
    }
    diagnostics?.listCandidate();
    let textReadError: unknown;
    const text = await card.innerText({ timeout: 1500 }).catch(error => {
      textReadError = error;
      return "";
    });
    const nested = await card.evaluate(
      (root, selector) => Boolean(root.parentElement?.closest(selector)),
      ORDER_CARD_SELECTOR,
    );
    if (nested) {
      // The broad legacy selector also matches nested product links/widgets.
      // They are not independent order records. A record-shaped nested card is
      // unsupported and must fail rather than borrow its parent's identity/date.
      if (
        (await card
          .locator('.order-header,.order-info,[data-component="orderHeader"]')
          .count()) ||
        parseOrderDateFromText(text) !== null ||
        /\border\s*(?:#|ID\s*:|number\s*:)|\b[A-Z0-9]{3}-\d{7}-\d{7}\b/i.test(
          text,
        )
      )
        unresolved("CARD_NESTED_RECORD");
      continue;
    }
    if (!text) unresolved("CARD_TEXT_MISSING", "LIST_FACTS_MISSING", textReadError);

    let identityText = text;
    const headers = card.locator(
      '.order-header,.order-info,[data-component="orderHeader"]',
    );
    const visibleHeaders: string[] = [];
    for (let h = 0; h < (await headers.count()); h++)
      if (await headers.nth(h).isVisible())
        visibleHeaders.push(await headers.nth(h).innerText());
    // An ordinary card can mention another order in its body. Its independently
    // declared header owns selection; an unfamiliar declared header cannot fall
    // back to a convenient recognized ID elsewhere in that body.
    if (
      visibleHeaders.length === 1 &&
      (parseOrderIdFromText(visibleHeaders[0]) ||
        /\border\s*(?:#|ID\b|number\b)/i.test(visibleHeaders[0]))
    )
      identityText = visibleHeaders[0];
    const orderId = parseOrderIdFromText(identityText);
    const orderDateKey = parseOrderDateFromText(text);
    if (proof) proof.orderId = orderId ?? undefined;
    if (!orderId) unresolved("CARD_ID_MISSING", "LIST_FACTS_MISSING");
    if (orderDateKey === null) unresolved("CARD_DATE_MISSING", "LIST_FACTS_MISSING");
    let validDate: number;
    try {
      validDate = parseInputDate(keyToIso(orderDateKey));
    } catch (error) {
      unresolved("CARD_DATE_INVALID", undefined, error);
    }
    if (validDate !== orderDateKey) unresolved("CARD_DATE_INVALID");
    const cardEvidence = proof && await readCardEvidence(card, orderId, ORDER_CARD_SELECTOR);
    if (proof && cardEvidence) {
      if (proof.seen.has(orderId.toLowerCase())) unresolved("CARD_ALREADY_SEEN");
      if (proof.year !== undefined && Math.trunc(orderDateKey / 10000) !== proof.year)
        unresolved("CARD_YEAR_MISMATCH");
      if (parseOrderIdFromText(cardEvidence.header) !== orderId)
        unresolved("CARD_HEADER_ID_MISMATCH");
      if (parseOrderDateFromText(cardEvidence.header) !== orderDateKey)
        unresolved("CARD_HEADER_DATE_MISMATCH");
      proof.seen.add(orderId.toLowerCase());
    }
    dates.push(orderDateKey);
    diagnostics?.listCandidate({ orderId, orderDate: keyToIso(orderDateKey) });
    const previousBill = cardKinds.get(orderId);
    try {
      if (await verifyCreditCardBillPaymentCard(card, orderId, ORDER_CARD_SELECTOR)) {
        const evidence = cardEvidence ?? await readCardEvidence(card, orderId, ORDER_CARD_SELECTOR)
          .catch((error: unknown): never => { throw unverifiedCreditCardBill(error); });
        if (parseOrderIdFromText(evidence.header) !== orderId ||
            parseOrderDateFromText(evidence.header) !== orderDateKey ||
            !await verifyCreditCardBillPaymentCard(card, orderId, ORDER_CARD_SELECTOR))
          throw unverifiedCreditCardBill();
        if (known.has(orderId) || dedupe.has(orderId) || (previousBill &&
            (!previousBill.bill || previousBill.date !== orderDateKey)))
          throw new DiagnosticError(
            "list", "LIST_DUPLICATE_CONFLICT", "Credit-card bill payment cards conflict.",
          );
        const inWindow = !selection ||
          (orderDateKey >= selection.startKey && orderDateKey <= selection.endKey);
        cardKinds.set(orderId, {
          funding: false, bill: inWindow ? "excluded" : "outside-window", date: orderDateKey,
        });
        if (proof && inWindow)
          proof.exclusions.push({ orderId, orderDate: keyToIso(orderDateKey), reason: "CREDIT_CARD_BILL_PAYMENT" });
        if (!previousBill && inWindow)
          diagnostics?.listAudit(
            "LIST_CREDIT_CARD_BILL_PAYMENT_EXCLUDED",
            [...cardKinds.values()].filter(kind => kind.bill === "excluded").length,
          );
        diagnostics?.listCandidate();
        continue;
      }
      if (previousBill?.bill)
        throw new DiagnosticError(
          "list", "LIST_DUPLICATE_CONFLICT", "Credit-card bill payment classification changed.",
        );
    } catch (error) {
      diagnostics?.listAudit("LIST_ORDER_UNRESOLVED", 1);
      throw error;
    }
    const previousFlight = cardKinds.get(orderId);
    let flight: Awaited<ReturnType<typeof verifyFlightBookingCard>>;
    try {
      flight = await verifyFlightBookingCard(
        card, orderId, keyToIso(orderDateKey), ORDER_CARD_SELECTOR,
      );
      if (flight) {
        const total = await extractHeaderOrderTotal(card);
        const refreshed = await verifyFlightBookingCard(
          card, orderId, keyToIso(orderDateKey), ORDER_CARD_SELECTOR,
        );
        const freshTotal = await extractHeaderOrderTotal(card);
        if (!total || !freshTotal || !refreshed ||
            refreshed.routingKey !== flight.routingKey ||
            refreshed.status !== flight.status ||
            total.currency !== freshTotal.currency ||
            Math.round(total.amount * 100) !== Math.round(freshTotal.amount * 100))
          throw new DiagnosticError(
            "list", "LIST_FLIGHT_UNVERIFIED",
            "Flight booking proof changed or is unavailable.",
          );
        const amount = Math.round(total.amount * 100);
        if (known.has(orderId) || (previousFlight &&
            (!previousFlight.flight || previousFlight.date !== orderDateKey ||
             previousFlight.amount !== amount ||
             previousFlight.flightStatus !== flight.status ||
             previousFlight.flightRoute !== flight.routingKey)))
          throw new DiagnosticError(
            "list", "LIST_DUPLICATE_CONFLICT", "Flight booking cards conflict.",
          );
        const inWindow = !selection ||
          (orderDateKey >= selection.startKey && orderDateKey <= selection.endKey);
        cardKinds.set(orderId, {
          funding: false, flight: inWindow ? "excluded" : "outside-window",
          flightRoute: flight.routingKey, flightStatus: flight.status,
          date: orderDateKey, amount,
        });
        if (proof && inWindow) proof.exclusions.push({ orderId, orderDate: keyToIso(orderDateKey), reason: "FLIGHT_BOOKING" });
        if (!previousFlight && inWindow)
          diagnostics?.listAudit(
            "LIST_FLIGHT_BOOKING_EXCLUDED",
            [...cardKinds.values()].filter(kind => kind.flight === "excluded").length,
          );
        diagnostics?.listCandidate();
        continue;
      }
      if (previousFlight?.flight)
        throw new DiagnosticError(
          "list", "LIST_DUPLICATE_CONFLICT", "Flight booking classification changed.",
        );
    } catch (error) {
      diagnostics?.listAudit("LIST_ORDER_UNRESOLVED", 1);
      throw error;
    }
    if (orderId.startsWith("D01-")) {
      const previous = cardKinds.get(orderId);
      if (
        previous &&
        (!previous.digital ||
          previous.date !== orderDateKey ||
          (previous.digital === "excluded" && previous.amount !== 0))
      ) {
        diagnostics?.listAudit("LIST_ORDER_UNRESOLVED", 1);
        throw new DiagnosticError(
          "list",
          "LIST_DUPLICATE_CONFLICT",
          "Digital order cards conflict.",
        );
      }
      const inWindow =
        !selection ||
        (orderDateKey >= selection.startKey &&
          orderDateKey <= selection.endKey);
      if (inWindow) {
        if (
          !previous &&
          [...cardKinds.values()].some((kind) => kind.digital === "excluded")
        )
          unresolved("DIGITAL_DUPLICATE_EXCLUSION");
        try {
          await verifyDigitalUpgrade(
            targetPage,
            card,
            orderId,
            keyToIso(orderDateKey),
            proof ? requireResilientAuthentication : requireAuthentication,
          );
        } catch (error) {
          diagnostics?.listAudit("LIST_ORDER_UNRESOLVED", 1);
          throw error;
        }
        cardKinds.set(orderId, {
          funding: false,
          digital: "excluded",
          date: orderDateKey,
          amount: 0,
        });
        if (proof) proof.exclusions.push({ orderId, orderDate: keyToIso(orderDateKey), reason: "ALEXA_PLUS_UPGRADE" });
        if (!previous)
          diagnostics?.listAudit(
            "LIST_DIGITAL_UPGRADE_EXCLUDED",
            [...cardKinds.values()].filter(
              (kind) => kind.digital === "excluded",
            ).length,
          );
      } else
        cardKinds.set(orderId, {
          funding: false,
          digital: "outside-window",
          date: orderDateKey,
        });
      diagnostics?.listCandidate();
      continue;
    }
    const candidateIndex =
      selectedIndexes.get(orderId) ??
      (selection?.orderOffset ?? 0) + selectedIndexes.size - previousCount;
    const inspectKind =
      !!proof ||
      !selection ||
      candidateIndex < selection.maxOrders ||
      selectedIndexes.has(orderId) ||
      cardKinds.has(orderId);
    const wallet = inspectKind
      ? await classifyWalletFundingCard(
          card,
          text,
          orderId,
          ORDER_CARD_SELECTOR,
          keyToIso(orderDateKey),
        )
      : "not-observed";
    const funding = wallet === "funding-only";
    const fundingTotal = funding
      ? await extractHeaderOrderTotal(card)
      : undefined;
    const fundingAmount =
      fundingTotal === undefined
        ? undefined
        : Math.round(fundingTotal.amount * 100);
    const previousKind = cardKinds.get(orderId);
    if (
      (previousKind &&
        (previousKind.funding !== funding ||
          previousKind.digital ||
          (funding &&
            (previousKind.date !== orderDateKey ||
              previousKind.amount !== fundingAmount)))) ||
      (funding && known.has(orderId))
    ) {
      throw new DiagnosticError(
        "list",
        "LIST_DUPLICATE_CONFLICT",
        "Duplicate order cards have conflicting facts or classification.",
      );
    }
    if (inspectKind)
      cardKinds.set(orderId, {
        funding,
        date: orderDateKey,
        amount: fundingAmount,
      });
    if (funding) {
      if (proof && selection && orderDateKey >= selection.startKey && orderDateKey <= selection.endKey)
        proof.exclusions.push({ orderId, orderDate: keyToIso(orderDateKey), reason: "WALLET_FUNDING" });
      if (!previousKind) {
        diagnostics?.walletFundingExcluded(
          [...cardKinds.values()].filter((kind) => kind.funding).length,
        );
      }
      diagnostics?.listCandidate();
      continue;
    }

    // Fully cancelled legacy cards omit totals and data-component item markup,
    // but retain paired image/title product links.
    const cancelled = /\b(?:cancelled|canceled)\b/i.test(text);
    const cancelledItems = cancelled
      ? await extractCancelledOrderListItems(card)
      : [];
    const order: MinimalOrder = {
      orderId,
      orderDate: keyToIso(orderDateKey),
      orderDateKey,
      status: cancelled ? "cancelled" : undefined,
      cancelledItems: cancelled ? cancelledItems : undefined,
    };
    const orderIndex =
      selectedIndexes.get(orderId) ??
      (selection?.orderOffset ?? 0) + selectedIndexes.size - previousCount;
    if (proof && selection && orderDateKey >= selection.startKey && orderDateKey <= selection.endKey &&
        orderIndex >= selection.maxOrders)
      throw discoveryFailure({ phase: "card", predicate: "ORDER_CAP", expectedCount: selection.maxOrders }, "ORDER_CAP_REACHED");
    const selected =
      selectedIndexes.has(orderId) ||
      !selection ||
      (orderDateKey >= selection.startKey &&
        orderDateKey <= selection.endKey &&
        orderIndex < selection.maxOrders);
    if (selected || proof) {
      if (selected) {
        selectedIndexes.set(orderId, orderIndex);
        diagnostics?.select(order, orderIndex);
      }
      if (wallet === "unavailable")
        diagnostics?.note("list", "LIST_WALLET_EVIDENCE_UNAVAILABLE");
      await recordWalletCardDiagnostic(
        card,
        text,
        ORDER_CARD_SELECTOR,
        diagnostics,
      );
      diagnostics?.at("list", "LIST_TOTAL_READ_FAILED");
      order.nowDetailUrl = await discoverNowLink(
        card,
        targetPage.url(),
        orderId,
      );
      const total = await extractHeaderOrderTotal(card);
      if (!total && !cancelled) {
        throw new DiagnosticError(
          "list",
          "LIST_TOTAL_MISSING",
          "Order card has no independently validated header total.",
        );
      }
      order.orderTotal = safeMoney(total);
      if (selected && cardEvidence) {
        if (cardEvidence.fullCancellation) order.fullCancellation = true;
        if (cardEvidence.hfcHref) {
          const route = amazonUrl(cardEvidence.hfcHref, targetPage.url());
          if (!route) throw new ResilientExportError("ROUTE_UNSAFE");
          if (route.pathname === "/pay/transaction-details") {
            if (order.nowDetailUrl || order.status === "cancelled" || !isHfcUrl(route, orderId))
              throw new ResilientExportError("ROUTE_UNSAFE");
            order.hfcDetailUrl = route.href;
          }
        }
      }
    }
    const previous = dedupe.get(orderId) ?? known.get(orderId);
    if (previous && selected) assertMatchingListedFacts(previous, order);
    if (!dedupe.has(orderId)) dedupe.set(orderId, previous ?? order);
  }

  return { orders: [...dedupe.values()], dates };
}

async function getNextPageUrl(targetPage: Page): Promise<string | null> {
  const next = targetPage
    .locator("ul.a-pagination li.a-last:not(.a-disabled) a, .a-pagination .a-last:not(.a-disabled) a")
    .first();
  if ((await next.count().catch(() => 0)) === 0) return null;
  const href = await next.getAttribute("href").catch(() => null);
  if (!href) return null;
  return new URL(href, targetPage.url()).toString();
}

export async function listOrders(
  startDate: string,
  endDate: string,
  maxOrders: number,
  diagnostics?: FailureDiagnostics,
) {
  const startKey = parseInputDate(startDate);
  const endKey = parseInputDate(endDate);
  if (startKey > endKey)
    throw new Error("start_date must be on or before end_date.");

  const year = Math.trunc(endKey / 10000);
  if (Math.trunc(startKey / 10000) !== year) {
    throw new DiagnosticError(
      "list",
      "DATE_RANGE_UNSUPPORTED",
      "POC currently supports a date range within one calendar year.",
    );
  }

  const targetPage = await getPage(diagnostics);
  diagnostics?.at("list", "LIST_NAVIGATION_FAILED");
  await requireAuthentication(targetPage);

  let url: string | null =
    `https://www.${DOMAIN}/your-orders/orders?timeFilter=year-${year}&language=en_GB`;
  const matches: MinimalOrder[] = [];
  let pagesScanned = 0;
  const cardKinds = new Map<string, ListedCardKind>();

  while (url && pagesScanned < MAX_PAGES && matches.length < maxOrders) {
    diagnostics?.at("list", "LIST_NAVIGATION_FAILED");
    await targetPage.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 15000,
    });
    await requireAuthentication(targetPage);
    diagnostics?.at("list", "LIST_SELECTOR_MISSING");
    await targetPage.waitForSelector(ORDER_CARD_SELECTOR, { timeout: 3000 });
    diagnostics?.at("list", "LIST_FACTS_MISSING");

    diagnostics?.listed(matches, pagesScanned + 1);
    const parsed = await readCurrentOrderPage(targetPage, diagnostics, {
      startKey,
      endKey,
      orderOffset: matches.length,
      maxOrders,
      previousOrders: matches,
      cardKinds,
    });
    const pageOrders = parsed.orders;
    pagesScanned += 1;

    if (parsed.dates.length === 0) {
      throw new DiagnosticError(
        "list",
        "LIST_FACTS_MISSING",
        `Found order cards on page ${pagesScanned} but could not parse any order IDs/dates. Stop rather than scanning the whole year.`,
      );
    }

    for (const order of pageOrders) {
      if (order.orderDateKey >= startKey && order.orderDateKey <= endKey) {
        if (matches.some((previous) => previous.orderId === order.orderId)) continue;
        matches.push(order);
        if (matches.length >= maxOrders) break;
      }
    }

    diagnostics?.listed(matches, pagesScanned);
    const oldestKey = Math.min(
      ...pageOrders.map((order) => order.orderDateKey),
    );
    if (oldestKey < startKey || matches.length >= maxOrders) break;

    url = await getNextPageUrl(targetPage);
  }

  return {
    pagesScanned,
    audit: {
      creditCardBillPaymentsExcluded: [...cardKinds.values()].filter(kind => kind.bill === "excluded").length,
      flightBookingsExcluded: [...cardKinds.values()].filter(kind => kind.flight === "excluded").length,
      digitalOrdersExcluded: [...cardKinds.values()].filter(kind => kind.digital === "excluded").length,
      walletFundingExcluded: [...cardKinds.values()].filter(kind => kind.funding).length,
      unresolvedOrders: 0,
    },
    orders: matches.map(({ orderDateKey: _orderDateKey, ...order }) => order),
  };
}

/** Enumerate the entire selected filter before returning any detail candidates. */
export async function listOrdersWithCoverage(
  startDate: string,
  endDate: string,
  maxOrders: number,
  diagnostics: FailureDiagnostics,
  discoveryDate = currentAmazonDate(),
): Promise<{
  orders: ListedOrder[];
  exclusions: CoveredExclusion[];
  coverage: DiscoveryCoverage;
}> {
  const startKey = parseInputDate(startDate);
  const endKey = parseInputDate(endDate);
  const year = Math.trunc(startKey / 10000);
  if (
    startKey > endKey ||
    Math.trunc(endKey / 10000) !== year ||
    !Number.isInteger(maxOrders) ||
    maxOrders < 1 ||
    maxOrders > MAX_RESILIENT_ORDERS
  )
    throw new ResilientExportError("ARGUMENT_INVALID");

  const filter = discoveryFilterForWindow(startDate, endDate, discoveryDate);
  const recent = filter === "last30";
  const proof: NonNullable<OrderPageSelection["proof"]> = {
    year: recent ? undefined : year,
    seen: new Set<string>(),
    exclusions: [] as CoveredExclusion[],
  };
  const cardKinds = new Map<string, ListedCardKind>();
  const listed: MinimalOrder[] = [];
  const inWindow = (order: MinimalOrder): boolean =>
    order.orderDateKey >= startKey && order.orderDateKey <= endKey;
  const pages: DiscoveryCoverage["pages"] = [];
  const targetPage = await getPage(diagnostics);
  let next =
    "https://www.amazon.in/your-orders/orders?timeFilter=" +
    filter +
    "&language=en_GB";
  let cursor: Cursor | undefined;
  let declaredCount: number | null = null;
  let lastVisiblePage = 0;
  let selectedCount = 0;
  for (let index = 1; index <= MAX_RESILIENT_PAGES; index++) {
    const previousSize = proof.seen.size;
    const previousIds = new Set(proof.seen);
    const pageContext = {
      page: index, filter, cursor: cursor ?? null, previousDeclaredCount: declaredCount,
    };
    let navigationMismatch: DiscoveryRejection | undefined;
    const signals = await withNavigationProof(
      targetPage,
      (url) => {
        const { cursor: actual, rejection } = inspectListCursor(url, filter);
        if (!cursor && actual?.kind === "page" && actual.value === 0)
          return true;
        const matches = (
          !rejection &&
          actual?.kind === cursor?.kind &&
          actual?.value === cursor?.value
        );
        if (!matches) {
          const selected = url.searchParams.get("timeFilter") ?? "";
          navigationMismatch ??= {
            predicate: "LIST_NAVIGATION_REJECTED", nextCursor: actual ?? null,
            cursorRejection: rejection,
            selectedFilter: /^(?:last30|year-\d{4})$/.test(selected) ? selected : "other",
          };
        }
        return matches;
      },
      async () => {
        diagnostics.at("list", "LIST_NAVIGATION_FAILED");
        diagnostics.navigation("expected", next);
        await targetPage.goto(next, {
          waitUntil: "domcontentloaded",
          timeout: 15000,
        });
        await requireResilientAuthentication(targetPage, diagnostics);
        diagnostics.at("list", "LIST_SELECTOR_MISSING");
        await targetPage
          .locator(ORDER_CARD_SELECTOR + ", .num-orders, #time-filter")
          .first()
          .waitFor({ state: "attached", timeout: 3000 });
        diagnostics.at("list", "LIST_FACTS_MISSING");
        const parsed = await readCurrentOrderPage(targetPage, diagnostics, {
          startKey,
          endKey,
          maxOrders,
          orderOffset: selectedCount,
          cardKinds,
          proof,
        }).catch((error: unknown): never => {
          if (error instanceof DiagnosticError && error.stage === "list" && error.category === "validation")
            attachDiscoveryDiagnostic(error, {
              phase: "card", predicate: "LIST_CLASSIFICATION_REJECTED", listReason: error.reason,
              cardIndex: proof.cardIndex, orderId: proof.orderId,
            });
          else if (error instanceof ResilientExportError)
            attachDiscoveryDiagnostic(error, {
              phase: "card", predicate: "LIST_CLASSIFICATION_REJECTED",
              cardIndex: proof.cardIndex, orderId: proof.orderId,
            });
          throw error;
        });
        listed.push(...parsed.orders);
        selectedCount += parsed.orders.filter(inWindow).length;
        if (selectedCount >= MAX_RESILIENT_ORDERS)
          throw discoveryFailure({
            phase: "page-count", predicate: "ORDER_CAP", expectedCount: MAX_RESILIENT_ORDERS,
          }, "ORDER_CAP_REACHED");
        const evidence = await readPageEvidence(
          targetPage,
          filter,
          index,
          ORDER_CARD_SELECTOR,
        );
        await requireResilientAuthentication(targetPage, diagnostics);
        diagnostics.at("list", "LIST_FACTS_MISSING");
        return evidence;
      },
      diagnostics,
    ).catch((error: unknown): never => {
      if (error instanceof ResilientExportError && error.reason === "ROUTE_UNSAFE" && navigationMismatch)
        attachDiscoveryDiagnostic(error, { phase: "navigation", ...navigationMismatch });
      enrichDiscoveryDiagnostic(error, {
        ...pageContext, observedCount: Math.min(proof.seen.size, 100000),
        recordCount: Math.min(proof.seen.size - previousSize, 100000),
      });
      throw error;
    });
    const records = proof.seen.size - previousSize;
    lastVisiblePage = Math.max(lastVisiblePage, signals.lastVisiblePage);
    pages.push({ page: index, records, cursor: cursor ?? null });

    const evidence = {
      ...pageContext, declaredCount: signals.declaredCount, observedCount: proof.seen.size,
      recordCount: records, lastVisiblePage: Math.min(lastVisiblePage, 100000),
      disabledNext: signals.disabledNext, nextPresent: !!signals.next,
    };
    const reject = (
      phase: DiscoveryDiagnostic["phase"],
      failure: DiscoveryRejection,
    ): never => { throw discoveryFailure({ ...evidence, phase, ...failure }); };
    if (index === 1) declaredCount = signals.declaredCount;
    if (signals.recordIds.length !== records)
      reject("page-count", { predicate: "PAGE_RECORD_COUNT_MISMATCH", expectedCount: signals.recordIds.length });
    const conflictingId = signals.recordIds.find((id) => previousIds.has(id) || !proof.seen.has(id));
    if (conflictingId)
      reject("page-count", { predicate: "PAGE_IDENTITY_SET_MISMATCH", orderId: conflictingId });
    if (records > 100 || (cursor?.kind === "startIndex" && records > 10))
      reject("page-count", { predicate: "PAGE_RECORD_BOUND", expectedCount: cursor?.kind === "startIndex" ? 10 : 100 });
    if (declaredCount !== signals.declaredCount)
      reject("page-count", { predicate: "DECLARED_COUNT_CHANGED" });
    if (recent && declaredCount === null)
      reject("page-count", { predicate: "DECLARED_COUNT_REQUIRED" });
    if (declaredCount !== null && proof.seen.size > declaredCount)
      reject("page-count", { predicate: "OBSERVED_COUNT_EXCEEDS_DECLARED" });
    if (records === 0 && (index !== 1 || declaredCount !== 0 || !!signals.next))
      reject("page-count", { predicate: "EMPTY_PAGE_UNPROVEN" });

    if (!signals.next) {
      if (index < lastVisiblePage) reject("terminal", { predicate: "TERMINAL_LATER_ORDINAL" });
      if (declaredCount !== null && proof.seen.size !== declaredCount)
        reject("terminal", { predicate: "TERMINAL_COUNT_MISMATCH" });
      if (!signals.disabledNext && (recent || declaredCount === null))
        reject("terminal", { predicate: "TERMINAL_DISABLED_NEXT_REQUIRED" });
      if (recent && currentAmazonDate() !== discoveryDate)
        reject("terminal", { predicate: "DISCOVERY_DATE_CHANGED" });
      const orders = listed
        .filter(inWindow)
        .map(({ orderDateKey: _orderDateKey, ...order }) => order);
      const termination =
        !recent && records === 0
          ? "EMPTY_YEAR"
          : signals.disabledNext
            ? "DISABLED_NEXT"
            : "YEAR_COUNT";
      return {
        orders,
        exclusions: proof.exclusions,
        coverage: {
          filter,
          discoveryDate,
          termination,
          pagesScanned: index,
          pageLimit: MAX_RESILIENT_PAGES,
          orderLimit: maxOrders,
          declaredCount,
          pages,
          observedCount: proof.seen.size,
          outsideWindowCount:
            proof.seen.size - orders.length - proof.exclusions.length,
        },
      };
    }
    if (declaredCount !== null && declaredCount <= proof.seen.size)
      reject("next", { predicate: "NEXT_AFTER_DECLARED_COUNT" });
    if (index === MAX_RESILIENT_PAGES)
      throw discoveryFailure({ ...evidence, phase: "next", predicate: "NEXT_PAGE_CAP" }, "PAGE_CAP_REACHED");
    const pageUrl = targetPage.url();
    const previous =
      cursor ?? listCursor(new URL(pageUrl), filter) ?? undefined;
    try {
      ({ next, cursor } = advanceList(signals.next, pageUrl, filter, previous, records));
    } catch (error) {
      enrichDiscoveryDiagnostic(error, evidence);
      throw error;
    }
  }
  throw new ResilientExportError("PAGE_CAP_REACHED");
}

export function createCancelledOrderListDetail(
  orderId: string,
  listedOrder: ListedOrder | undefined,
  cancellationConfirmed: boolean,
  adjustments: OrderAdjustment[],
  detailOrderTotal?: Money,
) {
  // Require independent list/detail cancellation signals and no monetary rows.
  // The missing values remain missing; this does not synthesize a zero balance.
  if (
    !cancellationConfirmed ||
    listedOrder?.status !== "cancelled" ||
    listedOrder.orderTotal !== undefined ||
    !listedOrder.cancelledItems?.length ||
    adjustments.length !== 0 ||
    detailOrderTotal !== undefined
  ) {
    return null;
  }

  return {
    orderId,
    orderTotal: undefined,
    orderTotalSource: undefined,
    extractionSource: "cancelled-order-list",
    itemCount: listedOrder.cancelledItems.length,
    adjustments,
    items: listedOrder.cancelledItems.map((item) => ({
      asin: item.asin,
      productName: item.productName,
      quantity: item.quantity,
      unitPrice: undefined,
      itemTotal: undefined,
    })),
  };
}

export function preferCancelledOrderListDetail<T>(
  cancelledOrderListDetail: ReturnType<typeof createCancelledOrderListDetail>,
  _pricedDetailItems: T[],
): ReturnType<typeof createCancelledOrderListDetail> {
  // Once all cancellation safeguards produced this representation, detail-page
  // prices are not authoritative and must not displace the validated list data.
  return cancelledOrderListDetail;
}

export async function extractOrderItems(
  orderId: string,
  diagnostics?: ItemDiagnostics,
  listedOrder?: ListedOrder,
  trace?: FailureDiagnostics,
  resilient = false,
  requireStableDocument?: () => void,
) {
  const targetPage = await getPage(trace);
  const authenticate = async (target: Page): Promise<void> => {
    if (resilient) await requireResilientAuthentication(target, trace);
    else await requireAuthentication(target);
  };
  trace?.at("detail", "DETAIL_NAVIGATION_FAILED");
  await authenticate(targetPage);
  if (listedOrder?.nowDetailUrl) {
    if (listedOrder.orderId !== orderId) {
      throw new DiagnosticError("detail", "DETAIL_ORDER_MISMATCH", "Selected order identity does not match.");
    }
    if (listedOrder.status === "cancelled") {
      throw new DiagnosticError("detail", "NOW_EXTRACTION_FAILED", "Amazon Now cancellation requires independently supported order facts.");
    }
    trace?.provenance("amazon-now-order-details");
    const detail = await extractNowOrder(targetPage, orderId, listedOrder.nowDetailUrl,
      (authPage = targetPage) => authenticate(authPage), trace, listedOrder.orderTotal);
    trace?.detail(detail);
    return detail;
  }
  const header = directHeader(orderId);

  trace?.at("detail", "DETAIL_NAVIGATION_FAILED");
  trace?.navigation("expected", header.detailUrl);
  await targetPage.goto(header.detailUrl, {
    waitUntil: "domcontentloaded",
    timeout: 15000,
  });
  requireStableDocument?.();
  await authenticate(targetPage);
  trace?.at("detail", "DETAIL_ORDER_MISMATCH");
  const detailIdentity = resilient ? await rejectConflictingDetailIdentity(targetPage, orderId, trace) : undefined;
  trace?.at("detail", "DETAIL_SELECTOR_MISSING");
  await targetPage
    .waitForSelector(
      '[data-component="purchasedItems"], .a-box, #od-subtotals',
      { timeout: 2500 },
    )
    .catch((error: unknown) => {
      if (resilient && (!(error instanceof Error) || error.name !== "TimeoutError")) throw error;
      trace?.noteFailure("detail", "DETAIL_SELECTOR_MISSING", error);
    });

  // Capture the bounded order summary before invoice fallback can navigate away.
  const adjustments = await extractOrderSummaryAdjustments(targetPage, trace, resilient);
  trace?.captureAdjustments(adjustments);
  const cancellationConfirmed =
    listedOrder?.status === "cancelled" && (!resilient || listedOrder.fullCancellation === true) &&
    (await targetPage
      .locator(
        '[data-component="cancelled"], [data-component="cancelledOrderBanner"]',
      )
      .count()
      .catch(() => 0)) > 0;

  // The list's TOTAL is an observation, not proof of gross purchase value.
  // Validate the detail source even for cancellations before admitting nulls.
  trace?.at("detail", "DETAIL_TOTAL_READ_FAILED");
  const allowMissingTotal = createCancelledOrderListDetail(
    orderId, listedOrder, cancellationConfirmed, adjustments,
  ) !== null;
  const detailOrderTotal = await extractDetailOrderTotal(
    targetPage, orderId, allowMissingTotal, trace,
  );
  trace?.authoritativeTotal(detailOrderTotal);

  if (resilient) {
    const cancelled = createCancelledOrderListDetail(orderId, listedOrder, cancellationConfirmed, adjustments, detailOrderTotal);
    if (cancelled) return cancelled;
  }
  trace?.provenance("order-detail");
  trace?.at("items", "ITEM_EXTRACTION_FAILED");
  if (resilient) {
    try {
      const items = await readResilientRetailItems(targetPage, trace,
        detailIdentity && detailOrderTotal && requireStableDocument && listedOrder?.orderId === orderId &&
        listedOrder.status !== "cancelled" ? { ...detailIdentity, orderId, total: detailOrderTotal } : undefined,
      );
      return {
        orderId,
        orderTotal: safeMoney(detailOrderTotal),
        orderTotalSource: "order-detail-grand-total" as const,
        extractionSource: "order-detail",
        itemCount: items.length,
        adjustments,
        items,
      };
    } catch (error) {
      if (!(error instanceof RetailItemFactsError)) throw error;
      // A cancellation with incomplete facts cannot qualify as ordinary retail.
      if (!listedOrder || listedOrder.status === "cancelled" || !detailOrderTotal)
        throw new ResilientExportError("SYSTEMIC_FAILURE", { cause: error });
      await authenticate(targetPage);
      trace?.at("detail", "DETAIL_TOTAL_READ_FAILED");
      trace?.grandTotal({ expectedTotalPaise: Math.round(detailOrderTotal.amount * 100) });
      const finalTotal = await extractDetailOrderTotal(targetPage, orderId, false, trace);
      trace?.at("detail", "DETAIL_ORDER_MISMATCH");
      await rejectConflictingDetailIdentity(targetPage, orderId, trace);
      const health = await targetPage.evaluate(({ documentTime, authSelector }) => ({
        sameDocument: document.body !== null && document.readyState !== "loading" &&
          performance.timeOrigin === documentTime,
        authRequired: !!document.querySelector(authSelector),
      }), { documentTime: error.documentTime, authSelector: RESILIENT_AUTH_SELECTOR });
      if (health.authRequired) throw new AuthenticationRequiredError();
      if (!health.sameDocument || finalTotal?.amount !== detailOrderTotal.amount)
        throw new ResilientExportError("SYSTEMIC_FAILURE", { cause: error });
      throw error;
    }
  }
  let items = await extractItems(targetPage, header, diagnostics).catch((error: unknown) => {
    trace?.noteFailure("items", "ITEM_EXTRACTION_FAILED", error);
    return [];
  });
  trace?.captureItems(
    items.map((item) => ({
      asin: item.asin,
      productName: item.name,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      itemTotal: item.totalPrice,
    })),
  );
  if (!items.length) trace?.note("items", "ITEMS_EMPTY");
  let source = "order-detail";

  const cancelledOrderListDetail = createCancelledOrderListDetail(
    orderId,
    listedOrder,
    cancellationConfirmed,
    adjustments,
    detailOrderTotal,
  );
  const preferredCancelledDetail = preferCancelledOrderListDetail(
    cancelledOrderListDetail,
    items,
  );
  if (preferredCancelledDetail) {
    trace?.note("items", "CANCELLED_LIST_USED");
    trace?.detail(preferredCancelledDetail);
    return preferredCancelledDetail;
  }

  if (items.length === 0) {
    trace?.provenance("invoice-safe-fallback");
    trace?.at("invoice", "INVOICE_NAVIGATION_FAILED");
    await targetPage.goto(getInvoiceUrl(orderId, DOMAIN), {
      waitUntil: "domcontentloaded",
      timeout: 12000,
    });
    await authenticate(targetPage);
    trace?.at("invoice", "INVOICE_SELECTOR_MISSING");
    await targetPage
      .waitForSelector('[data-component="purchasedItems"], table', {
        timeout: 2000,
      })
      .catch((error: unknown) => {
        trace?.noteFailure("invoice", "INVOICE_SELECTOR_MISSING", error);
      });
    trace?.at("invoice", "INVOICE_EXTRACTION_FAILED");
    const invoiceItems = await extractDataComponentItems(
      targetPage,
      header,
      CURRENCY,
      diagnostics,
    ).catch((error: unknown) => {
      trace?.noteFailure("invoice", "INVOICE_EXTRACTION_FAILED", error);
      return null;
    });
    if (invoiceItems && invoiceItems.length > 0) {
      items = invoiceItems;
      source = "invoice-safe-fallback";
      trace?.note("invoice", "INVOICE_FALLBACK_USED");
    } else {
      trace?.note("invoice", "INVOICE_ITEMS_EMPTY");
    }
  }

  return {
    orderId,
    orderTotal: safeMoney(detailOrderTotal),
    orderTotalSource: "order-detail-grand-total" as const,
    extractionSource: source,
    itemCount: items.length,
    adjustments,
    items: items.map((item) => ({
      asin: item.asin,
      productName: item.name,
      quantity: item.quantity,
      unitPrice: safeMoney(item.unitPrice),
      itemTotal: safeMoney(item.totalPrice),
    })),
  };
}

/** Mark only the independently verified unsupported presentations as local. */
export async function extractResilientOrder(
  summary: ListedOrder,
  trace: FailureDiagnostics,
): Promise<Awaited<ReturnType<typeof extractOrderItems>>> {
  const target = page;
  if (!target || target.isClosed()) throw new ResilientExportError("SYSTEMIC_FAILURE");
  trace.observePage(target);
  const id = summary.orderId;
  if (summary.hfcDetailUrl) {
    const url = amazonUrl(summary.hfcDetailUrl);
    if (!url || !isHfcUrl(url, id)) throw new ResilientExportError("ROUTE_UNSAFE");
    await withNavigationProof(target, candidate => isHfcUrl(candidate, id), async () => {
      trace.navigation("expected", url.href);
      await target.goto(url.href, { waitUntil: "domcontentloaded", timeout: 15000 });
      await requireResilientAuthentication(target, trace);
      trace.at("detail", "DETAIL_SELECTOR_MISSING");
      await target.getByText(/^Transaction details$/i).first().waitFor({ timeout: 3000 });
      await rejectConflictingDetailIdentity(target, id, trace);
    }, trace);
    throw new UnresolvedOrderError("HFC_VOUCHER_UNSUPPORTED");
  }
  const allows = (url: URL): boolean => summary.nowDetailUrl !== undefined
    ? ["/uff/your-account/order-details", "/tez/browse/orderTracking"].includes(url.pathname) &&
      hasOrderIdentity(url, id)
    : ["/gp/your-account/order-details", "/your-orders/order-details",
       "/gp/css/summary/print.html"].includes(url.pathname) && hasOrderIdentity(url, id);

  if (summary.nowDetailUrl && summary.status === "cancelled") {
    const route = amazonUrl(summary.nowDetailUrl);
    if (!summary.fullCancellation || !route || !allows(route))
      throw new ResilientExportError("ROUTE_UNSAFE");
    await withNavigationProof(target, allows, async () => {
      trace.navigation("expected", route.href);
      await target.goto(route.href, { waitUntil: "domcontentloaded", timeout: 15000 });
      await requireResilientAuthentication(target, trace);
      trace.at("detail", "DETAIL_SELECTOR_MISSING");
      await target.waitForURL(url => url.pathname === "/tez/browse/orderTracking", { timeout: 5000 });
      await requireResilientAuthentication(target, trace);
      trace.at("detail", "DETAIL_ORDER_MISMATCH");
      const current = amazonUrl(target.url());
      if (!current || !allows(current)) throw new ResilientExportError("ROUTE_UNSAFE");
      const cancelText = /^(?:Order cancelled|Your order (?:is|was|has been) cancelled)$/i;
      await target.getByText(cancelText).first().waitFor({ timeout: 3000 });
      const ownsCancellation = await target.evaluate(({ id, statusPattern }) => {
        const current = (el: Element): boolean => {
          for (let node: Element | null = el; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true" ||
                style.display === "none" || ["hidden", "collapse"].includes(style.visibility) ||
                style.opacity === "0" || style.textDecorationLine.includes("line-through") ||
                node.matches("s,del,strike")) return false;
          }
          return el.getClientRects().length > 0;
        };
        const nodes = Array.from(document.body.querySelectorAll("*"));
        if (nodes.length > 8000) return false;
        const text = (el: Element): string => (el.textContent ?? "").replace(/\s+/g, " ").trim();
        const identity = /^(?:#\s*)?(?:\d{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
        const exact = nodes.filter(el => current(el) && identity.test(text(el)) &&
          !Array.from(el.children).some(child => identity.test(text(child))));
        if (exact.length !== 1 || text(exact[0]).replace(/^#\s*/, "") !== id) return false;
        const shown = (document.body.innerText ?? "").replace(/\s+/g, " ");
        return [...shown.matchAll(/\bOrder ID\s*:?\s*#?\s*([a-z0-9-]+)/gi)].some(m => m[1] === id) &&
          nodes.some(el => current(el) && new RegExp(statusPattern, "i").test(text(el))) &&
          !/\b(?:partially cancel|some items (?:were )?cancel|partially fulfilled)\b/i.test(shown);
      }, { id, statusPattern: cancelText.source });
      if (!ownsCancellation) throw new ResilientExportError("ROUTE_UNSAFE");
    }, trace);
    throw new UnresolvedOrderError("NOW_CANCELLATION_UNSUPPORTED");
  }
  const detail = await withNavigationProof(target, allows, async (requireStableDocument) => {
    try {
      return await extractOrderItems(id, trace.itemDiagnostics, summary, trace, true, requireStableDocument);
    } catch (error) {
      if (!(error instanceof RetailItemFactsError) || summary.nowDetailUrl !== undefined) throw error;
      // Return to the guard so final route, closure and observed failures veto
      // locality before the order can become a pending envelope outcome.
      return null;
    }
  }, trace);
  if (detail === null) throw new UnresolvedOrderError("RETAIL_ITEM_FACTS_UNVERIFIED");
  return detail;
}

const tools: Tool[] = [
  {
    name: "check_amazon_in_auth_status",
    description: "Check whether the dedicated local Chromium session is signed in to Amazon.in.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_amazon_in_orders",
    description: "List Amazon.in order IDs, dates and order-card total observations for a bounded date range. Priced JSON exports independently validate Order Details Grand Total. Returns no address, recipient or payment data.",
    inputSchema: {
      type: "object",
      properties: {
        start_date: { type: "string", description: "YYYY-MM-DD" },
        end_date: { type: "string", description: "YYYY-MM-DD" },
        max_orders: { type: "number", default: 20, description: "Default 20; hard maximum 50" },
      },
      required: ["start_date", "end_date"],
    },
  },
  {
    name: "get_amazon_in_order_items",
    description: "Read safe item-level details for one exact Amazon.in order ID. Excludes address, recipient, payment/card, gift-card and tracking data.",
    inputSchema: {
      type: "object",
      properties: {
        order_id: { type: "string", description: "Amazon order ID (standard 3-7-7 or Amazon Fresh UUID format)" },
      },
      required: ["order_id"],
    },
  },
];

const server = new Server(
  { name: "amazon-in-orders-hardened-poc-v3", version: "0.3.0-poc" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    const args = request.params.arguments as Record<string, unknown> | undefined;

    if (request.params.name === "check_amazon_in_auth_status") {
      const authenticated = await isAuthenticated(await getPage());
      return { content: [{ type: "text", text: JSON.stringify({ region: REGION, authenticated }, null, 2) }] };
    }

    if (request.params.name === "list_amazon_in_orders") {
      const startDate = String(args?.start_date ?? "");
      const endDate = String(args?.end_date ?? "");
      const requestedMax = Number(args?.max_orders ?? 20);
      const maxOrders = Math.max(1, Math.min(50, Math.trunc(requestedMax || 20)));
      const result = await listOrders(startDate, endDate, maxOrders);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { region: REGION, pagesScanned: result.pagesScanned, orderCount: result.orders.length, orders: result.orders },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (request.params.name === "get_amazon_in_order_items") {
      const orderId = String(args?.order_id ?? "");
      const standard = /^\d{3}-\d{7}-\d{7}$/;
      const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
      if (!standard.test(orderId) && !uuid.test(orderId)) {
        throw new Error("order_id must be a standard Amazon order ID or Amazon Fresh UUID.");
      }
      const result = await extractOrderItems(orderId);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }

    throw new Error(`Unknown tool: ${request.params.name}`);
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
    };
  }
});

export async function closeResilientBrowser(): Promise<void> {
  const context = browserContext;
  const healthy = context !== null && page !== null && !page.isClosed();
  try {
    await context?.close();
  } catch (error) {
    throw new ResilientExportError("SYSTEMIC_FAILURE", { cause: error });
  }
  if (!healthy)
    throw new ResilientExportError("SYSTEMIC_FAILURE", {
      cause: new Error("Chromium context or active page was unavailable before shutdown."),
    });
}

export async function closeBrowser(): Promise<void> {
  if (browserContext) await browserContext.close().catch(() => {});
}

async function shutdown(): Promise<void> {
  await closeBrowser();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[amazon-in-orders-hardened-poc-v3] Ready. Browser profile: ${BROWSER_DATA_DIR}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Unexpected POC error.");
    process.exit(1);
  });
}
