import type { Page, Request, Response } from "playwright";

export const MAX_RESILIENT_PAGES = 20;
export const MAX_RESILIENT_ORDERS = 50;

export const ORDER_LOCAL_REASONS = [
  "HFC_VOUCHER_UNSUPPORTED",
  "NOW_CANCELLATION_UNSUPPORTED",
  "RETAIL_ITEM_FACTS_UNVERIFIED",
  "TOTAL_MISMATCH",
] as const;
export type OrderLocalReason = (typeof ORDER_LOCAL_REASONS)[number];

export class UnresolvedOrderError extends Error {
  constructor(readonly reason: Exclude<OrderLocalReason, "TOTAL_MISMATCH">) {
    super(reason);
  }
}

export const GLOBAL_REASONS = [
  "ARGUMENT_INVALID",
  "AUTHENTICATION_REQUIRED",
  "DISCOVERY_UNPROVEN",
  "ORDER_CAP_REACHED",
  "PAGE_CAP_REACHED",
  "ROUTE_UNSAFE",
  "SYSTEMIC_FAILURE",
  "RESULT_INVALID",
  "OUTPUT_FAILED",
] as const;
export type GlobalReason = (typeof GLOBAL_REASONS)[number];

export class ResilientExportError extends Error {
  constructor(readonly reason: GlobalReason, options?: ErrorOptions) {
    super(reason, options);
    this.name = "ResilientExportError";
  }
}

export const EXCLUSION_REASONS = [
  "WALLET_FUNDING",
  "ALEXA_PLUS_UPGRADE",
  "FLIGHT_BOOKING",
  "CREDIT_CARD_BILL_PAYMENT",
] as const;
export interface CoveredIdentity {
  orderId: string;
  orderDate: string;
}
export interface CoveredExclusion extends CoveredIdentity {
  reason: (typeof EXCLUSION_REASONS)[number];
}
export const COVERAGE_ENDS = [
  "DISABLED_NEXT",
  "YEAR_COUNT",
  "EMPTY_YEAR",
] as const;
export type DiscoveryFilter = "last30" | `year-${number}`;

export function currentAmazonDate(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(Date.now());
  const { year, month, day } = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  return [year, month, day].join("-");
}

// Only the current, same-year rolling window is within the observed
// interior of the recent filter. Historical ranges require year coverage.
export function discoveryFilterForWindow(
  startDate: string,
  endDate: string,
  discoveryDate: string,
): DiscoveryFilter {
  const firstDay = new Date(discoveryDate + "T00:00:00Z");
  firstDay.setUTCDate(firstDay.getUTCDate() - 13);
  if (
    endDate === discoveryDate &&
    startDate.slice(0, 4) === endDate.slice(0, 4) &&
    startDate === firstDay.toISOString().slice(0, 10)
  )
    return "last30";
  return `year-${Number(startDate.slice(0, 4))}`;
}

export type ListCursor = { kind: "page" | "startIndex"; value: number };
export interface DiscoveryCoverage {
  filter: DiscoveryFilter;
  discoveryDate: string;
  termination: (typeof COVERAGE_ENDS)[number];
  pagesScanned: number;
  pageLimit: 20;
  orderLimit: number;
  declaredCount: number | null;
  pages: Array<{ page: number; records: number; cursor: ListCursor | null }>;
  observedCount: number;
  outsideWindowCount: number;
}

export function amazonUrl(value: string, base?: string): URL | undefined {
  try {
    const url = new URL(value, base);
    return url.protocol === "https:" &&
      ["www.amazon.in", "amazon.in"].includes(url.hostname) &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

export function hasOrderIdentity(url: URL, id: string): boolean {
  const ids = [...url.searchParams].filter(([key]) =>
    /^order[-_]?id$/i.test(key),
  );
  return ids.length === 1 && /^orderid$/i.test(ids[0][0]) && ids[0][1] === id;
}

export function isChallengeUrl(url: URL): boolean {
  return /^\/(?:ap\/(?:signin|cvf|mfa|challenge)(?:\/|$)|errors\/validateCaptcha(?:\/|$))/i.test(
    url.pathname,
  );
}

// Validate every real document request/response, even an intermediate redirect
// that never commits. Also validate committed history changes after a response.
export async function withNavigationProof<T>(
  page: Page,
  allows: (url: URL) => boolean,
  operation: (requireStableDocument: () => void) => Promise<T>,
  trace?: Pick<import("./failure-diagnostics").FailureDiagnostics, "navigation">,
): Promise<T> {
  let failure: GlobalReason | undefined;
  let documentMustStayStable = false;
  const reject = (reason: GlobalReason): void => {
    failure = failure === "ROUTE_UNSAFE" ? failure : reason;
  };
  const check = (value: string): void => {
    // Chromium may commit its own error document after a failed main request.
    if (value === "chrome-error://chromewebdata/") {
      if (!failure) reject("SYSTEMIC_FAILURE");
      return;
    }
    const url = amazonUrl(value);
    if (!url || (!isChallengeUrl(url) && !allows(url))) {
      trace?.navigation("rejected", value);
      reject("ROUTE_UNSAFE");
    }
    else if (isChallengeUrl(url) && !failure) reject("AUTHENTICATION_REQUIRED");
  };
  const main = (request: Request): boolean =>
    request.isNavigationRequest() && request.frame() === page.mainFrame();
  const request = (value: Request): void => {
    if (main(value)) {
      trace?.navigation("request", value.url());
      check(value.url());
      if (documentMustStayStable && !failure) reject("SYSTEMIC_FAILURE");
    }
  };
  const response = (value: Response): void => {
    if (!main(value.request())) return;
    trace?.navigation("response", value.url(), value.status());
    if ([401, 403].includes(value.status())) reject("AUTHENTICATION_REQUIRED");
    else if (value.status() >= 400) reject("SYSTEMIC_FAILURE");
  };
  const requestFailed = (value: Request): void => {
    if (!main(value)) return;
    trace?.navigation("failed", value.url());
    if (!failure) reject("SYSTEMIC_FAILURE");
  };
  const committed = (frame: ReturnType<Page["mainFrame"]>): void => {
    if (frame === page.mainFrame()) {
      trace?.navigation("committed", frame.url());
      check(frame.url());
      if (documentMustStayStable && !failure) reject("SYSTEMIC_FAILURE");
    }
  };
  const crashed = (): void => {
    trace?.navigation("crash", page.url());
    reject("SYSTEMIC_FAILURE");
  };
  page.on("request", request);
  page.on("response", response);
  page.on("requestfailed", requestFailed);
  page.on("framenavigated", committed);
  page.on("crash", crashed);
  let result: T;
  try {
    result = await operation(() => { documentMustStayStable = true; });
    if (page.isClosed()) reject("SYSTEMIC_FAILURE");
    check(page.url());
  } catch (error) {
    if (failure) throw new ResilientExportError(failure, { cause: error });
    throw error;
  } finally {
    page.off("request", request);
    page.off("response", response);
    page.off("requestfailed", requestFailed);
    page.off("framenavigated", committed);
    page.off("crash", crashed);
  }
  if (failure) throw new ResilientExportError(failure);
  return result;
}
