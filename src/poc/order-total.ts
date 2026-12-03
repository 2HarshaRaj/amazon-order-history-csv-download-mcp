import type { Locator, Page } from "playwright";
import { z } from "zod/v4";
import { Money, parseMoney } from "../core/types/money";
import { DiagnosticError, type FailureDiagnostics } from "./failure-diagnostics";

// Header regions used by modern and legacy order cards. Never search the card
// body for prices, subtotals, payment balances, or a generic first rupee amount.
const HEADER_SELECTOR =
  '.order-header, .order-info, [data-component="orderHeader"]';
const EXCLUDED_CONTEXT =
  '[data-component="purchasedItems"], [data-component="viewPaymentPlanSummaryWidget"], [data-component="paymentSummary"], .a-popover, .a-popover-content, [role="dialog"], [aria-hidden="true"]';
// Explicit gross-total labels declare a total even when their value is unreadable.
// Keep bare "Total" scoped so unrelated labels such as "Total orders" stay ignored.
const TOTAL_CANDIDATE =
  /^(?:(?:order|grand)\s+total\b|total(?:\s*:|\s*(?:₹|INR\b)|\s*$))/i;
const PAIR =
  /^(?:(?:order|grand)\s+)?total\s*:?\s*(?:₹|INR\s*)\s*((?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d{1,2})?)$/i;
const totalText = z.string().max(200);
const READ_TIMEOUT = 1500;
const MAX_CANDIDATES = 16;

async function containsExcludedContent(
  scope: Locator,
  detail = false,
): Promise<boolean> {
  const excluded = scope.locator(EXCLUDED_CONTEXT);
  const count = await excluded.count();
  if (count > MAX_CANDIDATES) {
    throw new DiagnosticError(
      detail ? "detail" : "list",
      detail ? "DETAIL_TOTAL_AMBIGUOUS" : "LIST_TOTAL_AMBIGUOUS",
      "Total has ambiguous nested regions.",
    );
  }
  for (let index = 0; index < count; index++) {
    if (await excluded.nth(index).isVisible()) return true;
  }
  return false;
}

/** A complete header label/value pair only, with explicit INR and exact paise. */
export function parseHeaderTotalText(text: string): Money | undefined {
  const validated = totalText.safeParse(text);
  if (!validated.success) return undefined;
  const match = PAIR.exec(validated.data.replace(/\u00a0/g, " ").trim());
  if (!match) return undefined;
  const money = parseMoney(`₹${match[1]}`, "INR");
  return Number.isFinite(money.amount) &&
    money.amount >= 0 &&
    Number.isSafeInteger(Math.round(money.amount * 100))
    ? money
    : undefined;
}

/** Return no total only when no visible header total was declared at all.
 * A declared but unreadable/conflicting total must never become an unpriced
 * cancellation. Every visible candidate must agree; there is no first-match win.
 */
export async function extractHeaderOrderTotal(
  card: Locator,
): Promise<Money | undefined> {
  const headers = card.locator(HEADER_SELECTOR);
  const headerCount = await headers.count();
  if (headerCount > MAX_CANDIDATES)
    throw new DiagnosticError(
      "list",
      "LIST_TOTAL_AMBIGUOUS",
      "Order header has ambiguous total regions.",
    );
  const totals = new Map<number, Money>();
  let count = 0;
  for (let index = 0; index < headerCount; index++) {
    const header = headers.nth(index);
    if (!(await header.isVisible())) continue;
    const candidates = header.getByText(TOTAL_CANDIDATE);
    const candidateCount = await candidates.count();
    count += candidateCount;
    if (count > MAX_CANDIDATES)
      throw new DiagnosticError(
        "list",
        "LIST_TOTAL_AMBIGUOUS",
        "Order header has ambiguous total candidates.",
      );
    for (
      let candidateIndex = 0;
      candidateIndex < candidateCount;
      candidateIndex++
    ) {
      const candidate = candidates.nth(candidateIndex);
      if (!(await candidate.isVisible())) continue;
      if (
        await candidate.evaluate(
          (element, selector) => element.closest(selector) !== null,
          EXCLUDED_CONTEXT,
          { timeout: READ_TIMEOUT },
        )
      )
        continue;
      let scope = candidate;
      let total: Money | undefined;
      // Span pairs and label/value rows can be wrapped in a small header column.
      // Never climb out of a recognized header or accept additional row text.
      for (let depth = 0; depth < 4; depth++) {
        const inHeader = await scope.evaluate(
          (element, selector) => element.closest(selector) !== null,
          HEADER_SELECTOR,
          { timeout: READ_TIMEOUT },
        );
        if (!inHeader) break;
        if (!(await containsExcludedContent(scope))) {
          total = parseHeaderTotalText(
            await scope.innerText({ timeout: READ_TIMEOUT }),
          );
        }
        if (total) break;
        scope = scope.locator("xpath=..");
      }
      if (!total)
        throw new DiagnosticError(
          "list",
          "LIST_TOTAL_INVALID",
          "Order header total is not a validated INR label/value pair.",
        );
      totals.set(Math.round(total.amount * 100), total);
    }
  }
  if (totals.size > 1)
    throw new DiagnosticError(
      "list",
      "LIST_TOTAL_AMBIGUOUS",
      "Order header totals conflict.",
    );
  return totals.values().next().value;
}

const orderIdSchema = z
  .string()
  .regex(
    /^(?:\d{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i,
  );
const GRAND_TOTAL = /^grand\s+total\b/i;
// Let the retail scope check distinguish a validated detail total from a
// caller-supplied Money value without changing the total or its wire shape.
const verifiedDetailTotals = new WeakMap<Money, { page: Page; orderId: string; url: string }>();

export function hasVerifiedDetailTotal(page: Page, orderId: string, total: Money): boolean {
  const proof = verifiedDetailTotals.get(total);
  return proof?.page === page && proof.orderId === orderId && proof.url === page.url();
}

/** Read the explicit Grand Total before any invoice navigation. URL identity and
 * a unique visible detail summary bind the source to the requested order.
 * Missing is allowed only for the caller's independently confirmed cancellation;
 * any declared but invalid or conflicting amount still fails closed.
 */
export async function extractDetailOrderTotal(
  page: Page,
  orderId: string,
  allowMissing = false,
  trace?: FailureDiagnostics,
): Promise<Money | undefined> {
  trace?.grandTotal({ expectedSummaryCount: 1, expectedCurrency: "INR", absenceAllowed: allowMissing });
  let url: URL;
  try {
    orderIdSchema.parse(orderId);
    url = new URL(page.url());
    const ids = [
      ...url.searchParams.getAll("orderID"),
      ...url.searchParams.getAll("orderId"),
    ];
    const actual = orderIdSchema.safeParse(ids[0]);
    const expected = orderIdSchema.safeParse(orderId);
    trace?.grandTotal({
      expectedOrderId: expected.data,
      actualOrderId: actual.data,
      identityCount: ids.length,
    });
    if (
      url.protocol !== "https:" ||
      !["www.amazon.in", "amazon.in"].includes(url.hostname) ||
      url.port !== "" ||
      url.username ||
      url.password ||
      ![
        "/gp/your-account/order-details",
        "/your-orders/order-details",
      ].includes(url.pathname) ||
      ids.length !== 1 ||
      ids[0] !== orderId
    )
      throw new DiagnosticError("detail", "DETAIL_ORDER_MISMATCH", "Order-detail route or order identity differs from the requested order.");
  } catch (error) {
    if (error instanceof DiagnosticError) throw error;
    throw new DiagnosticError(
      "detail",
      "DETAIL_ORDER_MISMATCH",
      "Order-detail identity validation failed.",
      "validation",
      { cause: error },
    );
  }
  try {
    const summaries = page.locator("#od-subtotals");
    const count = await summaries.count();
    trace?.grandTotal({ summaryCount: count, actualTotalsPaise: [] });
    if (count > 1)
      throw new DiagnosticError(
        "detail",
        "DETAIL_TOTAL_AMBIGUOUS",
        "Order-detail summary is ambiguous.",
      );
    if (!count) {
      if (allowMissing) return undefined;
      throw new DiagnosticError(
        "detail",
        "DETAIL_TOTAL_MISSING",
        "Order-detail Grand Total is missing.",
      );
    }
    const summary = summaries.first();
    const identityMatches = await summary.evaluate(
      (element, expected) => {
        const owner = element.closest("[data-order-id]");
        return (
          (!owner || owner.getAttribute("data-order-id") === expected) &&
          !element.closest(
            '.js-order-card, .order-card, [data-component="orderCard"]',
          )
        );
      },
      orderId,
      { timeout: READ_TIMEOUT },
    );
    if (!identityMatches)
      throw new DiagnosticError(
        "detail",
        "DETAIL_ORDER_MISMATCH",
        "Order-detail summary identity validation failed.",
      );
    if (!(await summary.isVisible())) {
      if (
        allowMissing &&
        (await summary.evaluate(
          (element) => !element.textContent?.trim(),
          undefined,
          { timeout: READ_TIMEOUT },
        ))
      )
        return undefined;
      throw new DiagnosticError(
        "detail",
        "DETAIL_TOTAL_INVALID",
        "Order-detail summary is not visible.",
      );
    }
    const candidates = summary.getByText(GRAND_TOTAL);
    const candidateCount = await candidates.count();
    trace?.grandTotal({ candidateCount });
    if (candidateCount > MAX_CANDIDATES)
      throw new DiagnosticError(
        "detail",
        "DETAIL_TOTAL_AMBIGUOUS",
        "Order-detail Grand Total candidates are ambiguous.",
      );
    const totals = new Map<number, Money>();
    for (let index = 0; index < candidateCount; index++) {
      const candidate = candidates.nth(index);
      if (
        !(await candidate.isVisible()) ||
        (await candidate.evaluate(
          (element, selector) => !!element.closest(selector),
          EXCLUDED_CONTEXT,
          { timeout: READ_TIMEOUT },
        ))
      )
        continue;
      const candidateOwnerMatches = await candidate.evaluate(
        (element, expected) => {
          const owner = element.closest("[data-order-id]");
          return (
            (!owner || owner.getAttribute("data-order-id") === expected) &&
            !element.closest(
              '.js-order-card, .order-card, [data-component="orderCard"]',
            )
          );
        },
        orderId,
        { timeout: READ_TIMEOUT },
      );
      if (!candidateOwnerMatches)
        throw new DiagnosticError(
          "detail",
          "DETAIL_ORDER_MISMATCH",
          "Grand Total summary owner does not match the requested order.",
        );
      let scope = candidate;
      let total: Money | undefined;
      for (let depth = 0; depth < 4; depth++) {
        if (
          !(await scope.evaluate(
            (element) => !!element.closest("#od-subtotals"),
            undefined,
            { timeout: READ_TIMEOUT },
          ))
        )
          break;
        if (!(await containsExcludedContent(scope, true))) {
          const text = await scope.innerText({ timeout: READ_TIMEOUT });
          if (GRAND_TOTAL.test(text.trim())) total = parseHeaderTotalText(text);
        }
        if (total) break;
        scope = scope.locator("xpath=..");
      }
      if (!total)
        throw new DiagnosticError(
          "detail",
          "DETAIL_TOTAL_INVALID",
          "Order-detail Grand Total is not a validated INR label/value pair.",
        );
      totals.set(Math.round(total.amount * 100), total);
      trace?.grandTotal({ actualTotalsPaise: [...totals.keys()].slice(0, 10) });
    }
    if (totals.size > 1)
      throw new DiagnosticError(
        "detail",
        "DETAIL_TOTAL_AMBIGUOUS",
        "Order-detail Grand Totals conflict.",
      );
    const total = totals.values().next().value;
    if (!total && !allowMissing)
      throw new DiagnosticError(
        "detail",
        "DETAIL_TOTAL_MISSING",
        "Order-detail Grand Total is missing.",
      );
    if (total) verifiedDetailTotals.set(total, { page, orderId, url: url.href });
    return total;
  } catch (error) {
    if (error instanceof DiagnosticError) throw error;
    throw new DiagnosticError(
      "detail",
      "DETAIL_TOTAL_READ_FAILED",
      "Order-detail Grand Total could not be read.",
      error instanceof Error && error.name === "TimeoutError" ? "timeout" : "operation-failed",
      { cause: error },
    );
  }
}
