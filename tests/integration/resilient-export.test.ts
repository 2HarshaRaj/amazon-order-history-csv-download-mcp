import { existsSync, readFileSync } from "fs";
import { access, readFile, readdir, rm } from "fs/promises";
import { makeTestDirectory } from "../helpers/temp-directory";
import {
  FailureDiagnostics,
  type FailureReport,
  writeDiscoveryDiagnostic,
  writeFailureReport,
} from "../../src/poc/failure-diagnostics";
import { join } from "path";
import { Browser, BrowserContext, chromium } from "playwright";
import {
  runResilientExport,
  runExport,
  createExportDocument,
  type ResilientCliOptions,
  type JsonExport,
} from "../../src/poc/export-json";
import { FLIGHT_SERVICE_ASIN } from "../../src/poc/flight-booking";
import {
  billFixtureImage,
  billFixturePixel,
  creditCardBillCard,
} from "../helpers/credit-card-bill-card";
import { ALEXA_UPGRADE } from "../../src/poc/digital-upgrade";
import * as discovery from "../../src/poc/resilient-discovery";
import * as discoveryProof from "../../src/poc/resilient-proof";
import type { ResilientRetailDiagnostic } from "../../src/poc/resilient-retail-diagnostics";
import type { DiscoveryDiagnostic } from "../../src/poc/resilient-discovery-diagnostics";
import {
  closeBrowser,
  closeResilientBrowser,
  extractResilientOrder,
  extractOrderItems,
  listOrders,
  listOrdersWithCoverage,
} from "../../src/poc/hardened-index-v3";

const executablePath = [chromium.executablePath(), "/usr/bin/chromium"].find(
  existsSync,
);
const testBrowser = executablePath ? describe : describe.skip;
const batchId = "01234567-89ab-4cde-8f01-234567890abc";
const options: ResilientCliOptions = {
  mode: "resilient",
  batchId,
  startDate: "2026-09-02",
  endDate: "2026-09-03",
  maxOrders: 50,
  output: join(__dirname, "..", "amazon-resilient-results", batchId + ".json"),
};
const id = (n: number): string => "111-0000000-" + String(n).padStart(7, "0");
const detail = readFileSync(
  join(__dirname, "fixtures", "order-detail-in-grand-total.html"),
  "utf8",
);
const shipmentDetail = readFileSync(
  join(__dirname, "fixtures", "order-detail-in-shipment-retail.html"),
  "utf8",
).replace(/\r\n/g, "\n");
const blankQuantity = '<div data-component="quantity" aria-label=""></div>';
const emptyClassQuantity = '<div class="" data-component="quantity"> \t\n </div>';
const explicitOne = '<div data-component="quantity">1</div>';
const explicitTwo = '<div data-component="quantity">Qty: 2</div>';
const observedQuantityBadge = '<div class="od-item-view-qty"><span>2</span></div>';
const itemImageComponent = '<div data-component="itemImage">';
const shipmentWithImageBadge = (badge: string): string =>
  shipmentDetail.replace(itemImageComponent, itemImageComponent + badge);
const shipmentCard = '<div data-component="orderCard">';
function card(
  n: number,
  day = 3,
  body = "",
  action = "",
  total = "Total ₹1,225.00",
): string {
  return (
    '<section class="order-card"><div class="order-header"><div>Order placed ' +
    day +
    " September 2026</div><div>Order # <span>" +
    id(n) +
    "</span></div><div>" +
    total +
    "</div>" +
    action +
    "</div>" +
    body +
    "</section>"
  );
}
const next = (n: number, suffix = ""): string =>
  '<ul class="a-pagination"><li class="a-last"><a href="?timeFilter=year-2026&amp;page=' +
  n +
  suffix +
  '">Next</a></li></ul>';
const end =
  '<ul class="a-pagination"><li class="a-last a-disabled">Next</li></ul>';
const count = (n: number): string =>
  '<span class="num-orders">' +
  n +
  (n === 1 ? " order" : " orders") +
  ' placed in</span><select id="time-filter"><option selected value="year-2026">2026</option></select>';
const recentWindow = { startDate: "2026-09-07", endDate: "2026-09-20" };
const recentCount = (n: number): string =>
  "<div><span>" +
  n +
  (n === 1 ? " order" : " orders") +
  " placed in</span>" +
  '<div><select id="time-filter" style="display:none"><option selected value="last30">Last 30 days</option>' +
  '<option value="year-2026">2026</option></select></div></div>';
const recentPager = (page: number, nextCursor?: number): string =>
  '<ul class="a-pagination"><li class="a-selected">' +
  page +
  "</li>" +
  (nextCursor === undefined
    ? '<li class="a-last a-disabled">Next</li>'
    : '<li class="a-last"><a href="?timeFilter=last30&amp;page=' +
      nextCursor +
      '">Next</a></li>') +
  "</ul>";
const inertFallback =
  '<noscript><span data-ref="' +
  id(99) +
  '">Synthetic fallback</span></noscript>';
const hfcPath = (n: number): string =>
  "/pay/transaction-details?orderId=" +
  id(n) +
  "&amp;useCase=hfc_google_play_recharge&amp;ingress=HFC_ORDER_HISTORY&amp;marketplaceId=synthetic&amp;idempotencyId=fictional";
const voucher = (n: number, routeId = n): string =>
  card(
    n,
    3,
    '<div><a href="/dp/B000000099"><img alt="Fictional voucher image"></a>' +
      '<div class="yohtmlc-product-title"><a href="/dp/B000000099">Google Play Recharge Code synthetic voucher</a></div></div>',
    '<a href="' + hfcPath(routeId) + '">View order details</a>',
  );
const cancelledNow = (n: number): string =>
  card(
    n,
    3,
    "<h3>Order cancelled</h3>",
    '<a href="/uff/your-account/order-details?orderID=' +
      id(n) +
      '">View order details</a>',
    "",
  );
const wallet = (n: number, day = 3, status = "Money added"): string =>
  card(
    n,
    day,
    '<div><div class="a-row"><div><h3>Amazon Pay Wallet</h3></div></div>' +
      '<div class="a-row"><div><span>' + status + '</span></div></div>' +
      '<a href="/dp/B01LTHND2O"><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAUEBA==" width="10" height="10"></a>' +
      '<a href="/dp/B01LTHND2O">Amazon Pay Wallet</a></div>',
  );

interface Reply {
  html?: string;
  redirect?: string;
  status?: number;
  abort?: boolean;
}

testBrowser("resilient producer with offline Chromium", () => {
  let browser: Browser, context: BrowserContext, requests: URL[];
  let respond: (url: URL) => Reply;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath, headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    requests = [];
    context = await browser.newContext({
      offline: true,
      serviceWorkers: "block",
    });
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.href === billFixtureImage) {
        await route.fulfill({
          contentType: "image/gif",
          body: billFixturePixel,
        });
        return;
      }
      requests.push(url);
      const reply = respond(url);
      if (reply.abort) {
        await route.abort("failed");
        return;
      }
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: reply.html ?? "",
        status: reply.status ?? (reply.redirect ? 302 : 200),
        headers: reply.redirect ? { location: reply.redirect } : undefined,
      });
    });
    jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
  });
  afterEach(async () => {
    await closeBrowser();
    await context.close();
    jest.restoreAllMocks();
  });
  const run = (
    override: Partial<ResilientCliOptions> = {},
    report = jest.fn(async (_diagnostic: ResilientRetailDiagnostic) => {}),
    reportDiscovery = jest.fn(async (_diagnostic: DiscoveryDiagnostic) => {}),
    reportPending = jest.fn(async (_report: FailureReport) => {}),
  ) => {
    const write = jest.fn(async () => {});
    const close = jest.fn(closeResilientBrowser);
    const fatalReports: FailureReport[] = [];
    return {
      write,
      close,
      report,
      reportDiscovery,
      fatalReports,
      reportPending,
      promise: runResilientExport(
        { ...options, ...override },
        {
          discover: listOrdersWithCoverage,
          extract: extractResilientOrder,
          close,
          write,
          reportFatal: async (fatal) => {
            fatalReports.push(fatal);
            if (fatal.retail) await report(fatal.retail);
            if (fatal.discovery) await reportDiscovery(fatal.discovery);
          },
          reportPending,
        },
      ),
    };
  };
  const isList = (url: URL): boolean => url.pathname === "/your-orders/orders";
  const isDetails = (url: URL): boolean => !isList(url);
  const conventional = (url: URL): Reply => ({
    html: detail.replaceAll(
      "408-0000000-0000015",
      url.searchParams.get("orderID") ?? id(1),
    ),
  });

  test.each(["strict", "resilient"])("reconciles the accessibility price pair through the real %s reader", async (mode) => {
    respond = (url) => isList(url) ? { html: card(1) + end } : {
      html: conventional(url).html!
        .replace('<meta charset="utf-8">', '<meta charset="utf-8"><style>.a-offscreen{position:absolute;opacity:0}</style>')
        .replace('<span class="a-offscreen">₹1,220.00</span>',
          '<span class="a-price a-text-price"><span class="a-offscreen">₹1,220.00</span>' +
          '<span aria-hidden="true">₹1,220.00</span></span>'),
    };
    const purchase = {
      orderTotal: 1225, items: [expect.objectContaining({ unitPrice: 1220, quantity: 1, itemTotal: 1220 })],
    };
    if (mode === "strict") {
      let document: JsonExport | undefined;
      const write: typeof import("../../src/poc/export-json").validateAndWriteExport =
        async (_output, request, pages, orders, time, diagnostics) => {
          document = createExportDocument(request, pages, orders, time, diagnostics);
          return document;
        };
      await runExport(options, () => {}, {
        list: listOrders, extract: extractOrderItems, write,
        report: jest.fn(async () => {}), cleanup: jest.fn(async () => {}),
      });
      expect(document?.orders).toMatchObject([purchase]);
    } else {
      const result = await run().promise;
      expect(result.outcomes).toMatchObject([{ status: "verified", order: purchase }]);
    }
  });

  test.each<[string, string, Partial<DiscoveryDiagnostic>]>([
    ["count ambiguity", count(1) + count(1) + card(1) + end,
      { phase: "page-dom", predicate: "FILTER_SELECT_COUNT", matchCount: 2 }],
    ["declared count ambiguity", count(1) + '<span class="num-orders">2 orders placed in</span>' + card(1) + end,
      { phase: "page-dom", predicate: "DECLARED_COUNT_INVALID", matchCount: 2 }],
    ["filter mismatch", count(1).replace("year-2026", "year-2025") + card(1) + end,
      { phase: "page-dom", predicate: "FILTER_SELECTED_VALUE", selectedFilter: "year-2025" }],
    ["conflicting identity", card(1).replace('<section class="order-card">', '<section class="order-card" data-order-id="' + id(2) + '">') + end,
      { phase: "card", predicate: "CARD_DATA_ID_MISMATCH", orderId: id(1), cardIndex: 0 }],
    ["jumping cursor", card(1) + next(2),
      { phase: "next", predicate: "NEXT_CURSOR_NONCONSECUTIVE", nextCursor: { kind: "page", value: 2 }, expectedCursor: { kind: "page", value: 1 } }],
    ["ambiguous cursor", card(1) + next(1, "&amp;startIndex=10"),
      { phase: "next", predicate: "NEXT_CURSOR_INVALID", cursorRejection: "CURSOR_MULTIPLE", nextCursor: null }],
    ["contradictory terminal control", card(1) + end.replace("Next", '<a href="?timeFilter=year-2026&amp;page=1">Next</a>'),
      { phase: "page-dom", predicate: "NEXT_DISABLED_CONTRADICTION", disabledNext: true, matchCount: 1 }],
    ["terminal count mismatch", count(2) + card(1) + end,
      { phase: "terminal", predicate: "TERMINAL_COUNT_MISMATCH", declaredCount: 2, observedCount: 1, disabledNext: true, nextPresent: false }],
  ])("retains bounded evidence for %s and never writes an envelope", async (_name, html, diagnostic) => {
    respond = () => ({ html });
    const result = run();
    await expect(result.promise).rejects.toMatchObject({ reason: "DISCOVERY_UNPROVEN", message: "DISCOVERY_UNPROVEN" });
    expect(result.reportDiscovery).toHaveBeenCalledWith(expect.objectContaining({
      stage: "discovery", page: 1, filter: "year-2026", ...diagnostic,
    }));
    expect(result.write).not.toHaveBeenCalled();
    expect(requests.some(isDetails)).toBe(false);
  });

  test("records the first declared count and page cursor when the next page changes it", async () => {
    respond = (url) => url.searchParams.has("page")
      ? { html: count(3) + card(2) + end }
      : { html: count(2) + card(1) + next(1) };
    const result = run();
    await expect(result.promise).rejects.toMatchObject({ reason: "DISCOVERY_UNPROVEN" });
    expect(result.reportDiscovery).toHaveBeenCalledWith(expect.objectContaining({
      stage: "discovery", phase: "page-count", predicate: "DECLARED_COUNT_CHANGED",
      page: 2, previousDeclaredCount: 2, declaredCount: 3, observedCount: 2, recordCount: 1,
      cursor: { kind: "page", value: 1 }, disabledNext: true,
    }));
    expect(result.write).not.toHaveBeenCalled();
  });

  test("persists only structured evidence, and a report failure preserves the fatal disposition", async () => {
    respond = () => ({ html: count(2) + card(1) + end });
    const directory = await makeTestDirectory("discovery-44-");
    const reports = join(directory, "failure-reports");
    const reporter = jest.fn(async (diagnostic: DiscoveryDiagnostic) => {
      await writeDiscoveryDiagnostic(diagnostic, reports);
      await expect(writeDiscoveryDiagnostic({ ...diagnostic, rawHtml: "invented private field" }, reports))
        .rejects.toThrow("Diagnostic report failed safety validation.");
      throw new Error("Simulated report failure");
    });
    try {
      const result = run({}, undefined, reporter);
      await expect(result.promise).rejects.toMatchObject({ reason: "DISCOVERY_UNPROVEN" });
      expect(reporter).toHaveBeenCalledTimes(1);
      const files = await readdir(reports);
      expect(files).toHaveLength(1);
      expect(JSON.parse(await readFile(join(reports, files[0]), "utf8"))).toMatchObject({
        stage: "discovery", predicate: "TERMINAL_COUNT_MISMATCH", declaredCount: 2, observedCount: 1,
      });
      expect(result.write).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("the resilient runner retains the Chromium shutdown cause and does not publish", async () => {
    respond = (url) =>
      isList(url) ? { html: card(1) + end } : conventional(url);
    const directory = await makeTestDirectory("resilient-close-");
    const output = join(directory, "amazon-resilient-results", batchId + ".json");
    const close = jest
      .spyOn(context, "close")
      .mockRejectedValueOnce(new Error("synthetic shutdown failure"));
    try {
      const result = run({ output });
      await expect(result.promise).rejects.toMatchObject({ reason: "SYSTEMIC_FAILURE" });
      expect(result.fatalReports[0].fatal).toMatchObject({
        phase: "shutdown",
        exceptions: [
          { name: "ResilientExportError", message: "SYSTEMIC_FAILURE" },
          { name: "Error", message: "synthetic shutdown failure" },
        ],
      });
      expect(result.write).not.toHaveBeenCalled();
      expect(
        requests.some((url) => url.searchParams.get("orderID") === id(1)),
      ).toBe(true);
      expect(close).toHaveBeenCalledTimes(1);
      await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 15000);

  test("a failed and a successful wallet card count toward coverage without consuming merchandise slots or requesting detail", async () => {
    respond = url => isList(url)
      ? { html: count(3) + wallet(9, 3, "Payment failed") + wallet(8) + card(1) + end }
      : conventional(url);
    const result = await run({ maxOrders: 1 }).promise;
    expect(result.coverage).toMatchObject({ declaredCount: 3, observedCount: 3, outsideWindowCount: 0 });
    expect(result.counts).toMatchObject({ selected: 1, verified: 1, excluded: 2, walletFunding: 2 });
    expect(requests.filter(isDetails).map(url => url.searchParams.get("orderID"))).toEqual([id(1)]);
  });

  test("persists the real missing Grand Total exception, selected identity, product, DOM and navigation", async () => {
    respond = url => isList(url) ? { html: card(1) + end } : {
      html: '<div class="a-box" data-component="purchasedItems"><a href="/dp/B000000091">Invented retail product</a></div>',
    };
    const runResult = run();
    await expect(runResult.promise).rejects.toMatchObject({ reason: "SYSTEMIC_FAILURE" });
    const [report] = runResult.fatalReports;
    expect(report).toMatchObject({
      failure: { stage: "detail", reason: "DETAIL_TOTAL_MISSING", category: "validation" },
      order: { orderId: id(1), orderDate: "2026-09-03" },
      fatal: {
        phase: "order", checkpoint: "DETAIL_TOTAL_READ_FAILED",
        exceptions: [expect.objectContaining({
          name: "DiagnosticError", message: "Order-detail Grand Total is missing.",
          source: { file: expect.stringContaining("order-total.ts"), function: "extractDetailOrderTotal", line: expect.any(Number), column: expect.any(Number) },
        })],
        detailTotal: { expectedOrderId: id(1), actualOrderId: id(1), summaryCount: 0, expectedSummaryCount: 1 },
        dom: { grandTotalRegions: 0, purchasedItems: 1, productNames: ["Invented retail product"] },
        navigation: expect.arrayContaining([{ event: "response", route: "/gp/your-account/order-details", status: 200 }]),
      },
    });
    const directory = await makeTestDirectory("missing-grand-total-");
    try {
      await writeFailureReport(report, directory);
      const [file] = await readdir(directory);
      expect(JSON.parse(await readFile(join(directory, file), "utf8")).failure.reason).toBe("DETAIL_TOTAL_MISSING");
      expect(runResult.write).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("an aborted navigation preserves the original Playwright failure inside the route wrapper", async () => {
    respond = url => isList(url) ? { html: card(1) + end } : { abort: true };
    const result = run();
    await expect(result.promise).rejects.toMatchObject({ reason: "SYSTEMIC_FAILURE" });
    expect(result.fatalReports[0].fatal).toMatchObject({
      phase: "order", checkpoint: "DETAIL_NAVIGATION_FAILED",
      exceptions: [expect.objectContaining({ name: "ResilientExportError" }),
        expect.objectContaining({ message: expect.stringContaining("net::ERR_FAILED") })],
      navigation: expect.arrayContaining([expect.objectContaining({ event: "failed", route: "/gp/your-account/order-details" })]),
    });
    expect(result.write).not.toHaveBeenCalled();
  });

  test("legacy browser cleanup retains its best-effort behavior", async () => {
    respond = () => ({ html: count(0) });
    await listOrdersWithCoverage(
      options.startDate,
      options.endDate,
      options.maxOrders,
      new FailureDiagnostics(),
    );
    const close = jest
      .spyOn(context, "close")
      .mockRejectedValueOnce(new Error("synthetic shutdown failure"));
    await expect(closeBrowser()).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("continues complete discovery after an older card, then publishes independently validated outcomes", async () => {
    respond = (url) => {
      if (isList(url))
        return url.searchParams.has("page")
          ? { html: count(6) + cancelledNow(3) + card(4) + end }
          : {
              html:
                count(6) +
                voucher(1) +
                card(2, 1) +
                wallet(5) +
                wallet(6, 1) +
                next(1),
            };
      if (url.pathname === "/pay/transaction-details")
        return { html: "<h2>Transaction details</h2>" };
      if (url.pathname.startsWith("/uff/"))
        return {
          html:
            "<script>location.replace(" +
            JSON.stringify("/tez/browse/orderTracking?orderID=" + id(3)) +
            ")</script>",
        };
      if (url.pathname.startsWith("/tez/"))
        return {
          html:
            "<div><span>Order ID</span> <span>" +
            id(3) +
            "</span></div><h3>Your order has been cancelled</h3>",
        };
      return conventional(url);
    };
    const testRun = run({ maxOrders: 3 });
    const result = await testRun.promise;
    expect(result.disposition).toBe("partial");
    expect(result.selected.map((entry) => entry.orderId)).toEqual([
      id(1),
      id(3),
      id(4),
    ]);
    expect(result.outcomes).toEqual([
      expect.objectContaining({
        status: "unresolved",
        reason: "HFC_VOUCHER_UNSUPPORTED",
      }),
      expect.objectContaining({
        status: "unresolved",
        reason: "NOW_CANCELLATION_UNSUPPORTED",
      }),
      expect.objectContaining({
        status: "verified",
        order: expect.objectContaining({ orderTotal: 1225 }),
      }),
    ]);
    expect(result.coverage).toEqual({
      filter: "year-2026",
      discoveryDate: discoveryProof.currentAmazonDate(),
      termination: "DISABLED_NEXT",
      pagesScanned: 2,
      pageLimit: 20,
      orderLimit: 3,
      declaredCount: 6,
      observedCount: 6,
      outsideWindowCount: 2,
      pages: [
        { page: 1, records: 4, cursor: null },
        { page: 2, records: 2, cursor: { kind: "page", value: 1 } },
      ],
    });
    expect(result.exclusions).toEqual([
      { orderId: id(5), orderDate: "2026-09-03", reason: "WALLET_FUNDING" },
    ]);
    expect(result.counts).toMatchObject({
      selected: 3,
      verified: 1,
      unresolved: 2,
      excluded: 1,
      walletFunding: 1,
    });
    expect(testRun.write).toHaveBeenCalledTimes(1);
    expect(
      requests.some((url) => url.searchParams.get("orderID") === id(5)),
    ).toBe(false);
    expect(
      requests.some((url) => url.searchParams.get("orderID") === id(2)),
    ).toBe(false);
    expect(JSON.stringify(result)).not.toContain("idempotencyId");
  }, 25000);

  test("last30 walks both pages with inert fallback text before selecting exact dates", async () => {
    jest
      .spyOn(discoveryProof, "currentAmazonDate")
      .mockReturnValue(recentWindow.endDate);
    respond = (url) => {
      if (isDetails(url)) return conventional(url);
      const cursor = url.searchParams.get("page");
      return cursor === "1"
        ? {
            html:
              recentCount(4) +
              inertFallback +
              wallet(4, 7) +
              card(3, 20) +
              recentPager(2),
          }
        : {
            html:
              '<script>history.replaceState(null, "", "?timeFilter=last30&page=0")</script>' +
              recentCount(4) +
              inertFallback +
              card(1, 7) +
              card(2, 6) +
              recentPager(1, 1),
          };
    };
    const testRun = run(recentWindow);
    const result = await testRun.promise;
    expect(result.coverage).toEqual({
      filter: "last30",
      discoveryDate: "2026-09-20",
      termination: "DISABLED_NEXT",
      pageLimit: 20,
      pagesScanned: 2,
      orderLimit: 50,
      declaredCount: 4,
      observedCount: 4,
      outsideWindowCount: 1,
      pages: [
        { page: 1, records: 2, cursor: null },
        { page: 2, records: 2, cursor: { kind: "page", value: 1 } },
      ],
    });
    expect(result.selected).toEqual([
      { orderId: id(1), orderDate: "2026-09-07" },
      { orderId: id(3), orderDate: "2026-09-20" },
    ]);
    expect(result.exclusions).toEqual([
      {
        orderId: id(4),
        orderDate: "2026-09-07",
        reason: "WALLET_FUNDING",
      },
    ]);
    expect(
      requests.filter(isList).map((url) => url.searchParams.get("timeFilter")),
    ).toEqual(["last30", "last30"]);
    expect(
      requests.map((url) =>
        isList(url)
          ? url.searchParams.get("page")
          : url.searchParams.get("orderID"),
      ),
    ).toEqual([null, "1", id(1), id(3)]);
    expect(testRun.write).toHaveBeenCalledTimes(1);
  }, 20000);

  const oneOrderPage = recentCount(1) + card(1, 7) + recentPager(1);

  test("last30 completes a one-order result with an owned singular count and disabled Next", async () => {
    jest
      .spyOn(discoveryProof, "currentAmazonDate")
      .mockReturnValue(recentWindow.endDate);
    respond = (url) =>
      isList(url) ? { html: oneOrderPage } : conventional(url);
    const testRun = run(recentWindow);
    const result = await testRun.promise;
    expect(result).toMatchObject({
      schemaVersion: 3,
      disposition: "complete",
      coverage: {
        filter: "last30",
        termination: "DISABLED_NEXT",
        declaredCount: 1,
        observedCount: 1,
      },
      selected: [{ orderId: id(1), orderDate: "2026-09-07" }],
      outcomes: [{ status: "verified" }],
    });
    expect(requests.filter(isList)).toHaveLength(1);
    expect(testRun.write).toHaveBeenCalledTimes(1);
  });

  test.each([
    [
      "visible outside-card placement text",
      oneOrderPage + "<p>Order placed</p>",
    ],
    [
      "hidden outside-card identity text",
      oneOrderPage + "<p hidden>" + id(99) + "</p>",
    ],
    [
      "order text in the inert fallback parent",
      oneOrderPage + "<div>" + inertFallback + id(99) + "</div>",
    ],
    [
      "explicit unowned card marker",
      oneOrderPage + '<div data-component="orderCard"></div>',
    ],
    [
      "explicit marker on inert noscript",
      oneOrderPage +
        inertFallback.replace(
          "<noscript>",
          '<noscript data-component="orderCard">',
        ),
    ],
    [
      "explicit marker on the singular count",
      oneOrderPage.replace("<span>", '<span data-component="orderCard">'),
    ],
    [
      "explicit marker inside the singular count",
      oneOrderPage.replace(
        "1 order placed in",
        '1 order placed in<i data-component="orderCard"></i>',
      ),
    ],
    ["hidden singular count", oneOrderPage.replace("<span>", "<span hidden>")],
    [
      "duplicate owned singular counts",
      oneOrderPage.replace("</span>", "</span><span>1 order placed in</span>"),
    ],
    [
      "extra hidden singular count",
      oneOrderPage + "<p hidden>1 order placed in</p>",
    ],
    ["extra unowned singular count", oneOrderPage + "<p>1 order placed in</p>"],
    [
      "malformed singular count",
      oneOrderPage.replace("1 order placed in", "01 order placed in"),
    ],
    [
      "singular count with the wrong number",
      oneOrderPage.replace("1 order placed in", "2 order placed in"),
    ],
    [
      "extra identity text in the count",
      oneOrderPage.replace("1 order placed in", "1 order placed in " + id(99)),
    ],
    [
      "extra hidden order text inside the count",
      oneOrderPage.replace(
        "1 order placed in",
        "1 order placed in<i hidden>Order placed</i>",
      ),
    ],
  ])("rejects %s in the page evaluator", async (_label, html) => {
    const page = await context.newPage();
    const read = () =>
      discovery.readPageEvidence(page, "last30", 1, ".order-card");
    await page.setContent(oneOrderPage);
    await expect(read()).resolves.toMatchObject({
      declaredCount: 1,
      disabledNext: true,
    });
    await page.setContent(html);
    await expect(read()).rejects.toMatchObject({
      reason: "DISCOVERY_UNPROVEN",
    });
  });

  test("rejects visible noscript text when display contents removes the element box", async () => {
    const page = await context.newPage();
    const outsideId = id(99);
    await page.setContent(
      oneOrderPage + "<noscript>" + outsideId + "</noscript>",
    );
    const read = () =>
      discovery.readPageEvidence(page, "last30", 1, ".order-card");
    await expect(read()).resolves.toMatchObject({
      declaredCount: 1,
      disabledNext: true,
    });

    await page.addStyleTag({
      content: "noscript { display: contents !important }",
    });
    const evidence = await page
      .locator("noscript")
      .evaluate((node, identity) => {
        const text = node.firstChild;
        if (!text) throw new Error("Synthetic fallback is missing its text");
        const range = document.createRange();
        range.selectNodeContents(text);
        return {
          scriptingEnabled: window.matchMedia("(scripting: enabled)").matches,
          textOnly:
            node.childNodes.length === 1 && text.nodeType === Node.TEXT_NODE,
          display: getComputedStyle(node).display,
          elementRects: node.getClientRects().length,
          textRects: range.getClientRects().length,
          textInBody: document.body.innerText.includes(identity),
        };
      }, outsideId);
    expect(evidence).toMatchObject({
      scriptingEnabled: true,
      textOnly: true,
      display: "contents",
      elementRects: 0,
      textInBody: true,
    });
    expect(evidence.textRects).toBeGreaterThan(0);
    await expect(read()).rejects.toMatchObject({
      reason: "DISCOVERY_UNPROVEN",
    });
  });

  test("a noscript with element children retains its outside-card text checks", async () => {
    const page = await context.newPage();
    await page.setContent(oneOrderPage + inertFallback);
    const read = () =>
      discovery.readPageEvidence(page, "last30", 1, ".order-card");
    await expect(read()).resolves.toMatchObject({ declaredCount: 1 });
    await page.locator("noscript").evaluate((node) => {
      node.appendChild(document.createElement("span"));
    });
    await expect(read()).rejects.toMatchObject({
      reason: "DISCOVERY_UNPROVEN",
    });
  });

  test("a hidden text-only noscript still counts as outside-card evidence when scripting is disabled", async () => {
    const scriptsDisabled = await browser.newContext({
      offline: true,
      javaScriptEnabled: false,
      serviceWorkers: "block",
    });
    try {
      const page = await scriptsDisabled.newPage();
      const read = () =>
        discovery.readPageEvidence(page, "last30", 1, ".order-card");
      await page.setContent(oneOrderPage);
      await expect(read()).resolves.toMatchObject({ declaredCount: 1 });
      await page.setContent(
        oneOrderPage + "<noscript hidden>" + id(99) + "</noscript>",
      );
      await expect(read()).rejects.toMatchObject({
        reason: "DISCOVERY_UNPROVEN",
      });
    } finally {
      await scriptsDisabled.close();
    }
  });

  test.each<[string, string, "card" | "page" | "accounting" | "cursor"]>([
    [
      "missing native filter",
      recentCount(1).replace("time-filter", "unrelated") +
        card(1, 7) +
        recentPager(1),
      "page",
    ],
    [
      "mismatched filter selection",
      recentCount(1).replace('value="last30"', 'value="year-2026"') +
        card(1, 7) +
        recentPager(1),
      "page",
    ],
    [
      "mislabeled last30 option",
      recentCount(1).replace("Last 30 days", "Past 3 months") +
        card(1, 7) +
        recentPager(1),
      "page",
    ],
    [
      "missing count",
      recentCount(1).replace("1 order placed in", "Orders placed in") +
        card(1, 7) +
        recentPager(1),
      "accounting",
    ],
    [
      "unowned count",
      recentCount(1).replace("1 order placed in", "") +
        "<p>1 order placed in</p>" +
        card(1, 7) +
        recentPager(1),
      "page",
    ],
    [
      "unreconciled count",
      recentCount(2) + card(1, 7) + recentPager(1),
      "accounting",
    ],
    [
      "equal count without explicit terminal pager",
      recentCount(1) + card(1, 7),
      "accounting",
    ],
    [
      "zero count without explicit terminal pager",
      recentCount(0),
      "accounting",
    ],
    [
      "terminal with a visible higher page",
      recentCount(1) +
        card(1, 7) +
        recentPager(1).replace("</ul>", "<li>2</li></ul>"),
      "accounting",
    ],
    [
      "contradictory selected page",
      recentCount(1) + card(1, 7) + recentPager(2),
      "page",
    ],
    ["missing selected page", recentCount(1) + card(1, 7) + end, "page"],
    [
      "disabled Next with an active link",
      oneOrderPage.replace(
        "Next",
        '<a href="?timeFilter=last30&amp;page=1">Next</a>',
      ),
      "page",
    ],
    [
      "Next switches the URL filter",
      recentCount(2) +
        card(1, 7) +
        recentPager(1, 1).replace("timeFilter=last30", "timeFilter=year-2026"),
      "cursor",
    ],
    [
      "Next uses an unverified offset",
      recentCount(2) +
        card(1, 7) +
        recentPager(1, 1).replace("page=1", "startIndex=10"),
      "cursor",
    ],
    [
      "Next skips a page",
      recentCount(2) + card(1, 7) + recentPager(1, 2),
      "cursor",
    ],
    [
      "charge date without a purchase date",
      recentCount(1) +
        card(1, 7).replace("Order placed", "Subscription charged on") +
        recentPager(1),
      "card",
    ],
  ])(
    "refuses recent discovery with %s",
    async (_scenario, html, expectedStep) => {
      const read = jest.spyOn(discovery, "readPageEvidence");
      const advance = jest.spyOn(discovery, "advanceList");
      jest
        .spyOn(discoveryProof, "currentAmazonDate")
        .mockReturnValue(recentWindow.endDate);
      respond = () => ({ html });
      const testRun = run(recentWindow);
      await expect(testRun.promise).rejects.toMatchObject({
        reason: "DISCOVERY_UNPROVEN",
      });
      expect(testRun.write).not.toHaveBeenCalled();
      expect(requests.filter(isList)).toHaveLength(1);
      expect(requests.some(isDetails)).toBe(false);
      expect(advance).toHaveBeenCalledTimes(expectedStep === "cursor" ? 1 : 0);
      expect(read).toHaveBeenCalledTimes(expectedStep === "card" ? 0 : 1);
      if (expectedStep === "page")
        await expect(read.mock.results[0].value).rejects.toMatchObject({
          reason: "DISCOVERY_UNPROVEN",
        });
      if (expectedStep === "accounting" || expectedStep === "cursor")
        await expect(read.mock.results[0].value).resolves.toBeDefined();
    },
    12000,
  );

  test.each([
    [
      "repeat cursor",
      recentCount(3) + card(2, 8) + recentPager(2, 1),
      3,
      "accepted",
      2,
    ],
    [
      "repeat identity",
      recentCount(3) + card(1, 7) + recentPager(2, 2),
      3,
      "not-read",
      1,
    ],
    [
      "changed selector",
      recentCount(2).replace('value="last30"', 'value="year-2026"') +
        card(2, 8) +
        recentPager(2),
      2,
      "rejected",
      1,
    ],
    [
      "changed count",
      recentCount(3) + card(2, 8) + recentPager(2),
      2,
      "accepted",
      1,
    ],
  ])(
    "refuses recent discovery after a valid first page with %s",
    async (_scenario, html, firstCount, secondPageEvidence, advances) => {
      const read = jest.spyOn(discovery, "readPageEvidence");
      const advance = jest.spyOn(discovery, "advanceList");
      jest
        .spyOn(discoveryProof, "currentAmazonDate")
        .mockReturnValue(recentWindow.endDate);
      respond = (url) =>
        url.searchParams.has("page")
          ? { html }
          : {
              html: recentCount(firstCount) + card(1, 7) + recentPager(1, 1),
            };
      const testRun = run(recentWindow);
      await expect(testRun.promise).rejects.toMatchObject({
        reason: "DISCOVERY_UNPROVEN",
      });
      expect(testRun.write).not.toHaveBeenCalled();
      expect(requests.filter(isList)).toHaveLength(2);
      expect(requests.some(isDetails)).toBe(false);
      expect(advance).toHaveBeenCalledTimes(advances);
      expect(read).toHaveBeenCalledTimes(
        secondPageEvidence === "not-read" ? 1 : 2,
      );
      await expect(read.mock.results[0].value).resolves.toBeDefined();
      if (secondPageEvidence === "accepted")
        await expect(read.mock.results[1].value).resolves.toBeDefined();
      if (secondPageEvidence === "rejected")
        await expect(read.mock.results[1].value).rejects.toMatchObject({
          reason: "DISCOVERY_UNPROVEN",
        });
    },
    12000,
  );

  test("refuses a terminal page before a numbered page advertised earlier", async () => {
    jest
      .spyOn(discoveryProof, "currentAmazonDate")
      .mockReturnValue(recentWindow.endDate);
    respond = (url) =>
      url.searchParams.has("page")
        ? {
            html: recentCount(2) + card(2, 8) + recentPager(2),
          }
        : {
            html:
              recentCount(2) +
              card(1, 7) +
              recentPager(1, 1).replace("</ul>", "<li>3</li></ul>"),
          };
    const testRun = run(recentWindow);
    await expect(testRun.promise).rejects.toMatchObject({
      reason: "DISCOVERY_UNPROVEN",
    });
    expect(testRun.write).not.toHaveBeenCalled();
    expect(requests.some(isDetails)).toBe(false);
  });

  test("an explicit recent zero result can complete with proof of its end", async () => {
    jest
      .spyOn(discoveryProof, "currentAmazonDate")
      .mockReturnValue(recentWindow.endDate);
    respond = () => ({
      html:
        recentCount(0) +
        recentPager(1).replace(
          'class="a-last a-disabled"',
          'class="a-last" aria-disabled="true"',
        ),
    });
    await expect(run(recentWindow).promise).resolves.toMatchObject({
      disposition: "complete",
      selected: [],
      coverage: {
        filter: "last30",
        termination: "DISABLED_NEXT",
        declaredCount: 0,
        pagesScanned: 1,
      },
    });
  });

  test("does not publish recent coverage if the India date changes during discovery", async () => {
    jest
      .spyOn(discoveryProof, "currentAmazonDate")
      .mockReturnValueOnce(recentWindow.endDate)
      .mockReturnValue("2026-09-21");
    respond = () => ({ html: recentCount(1) + card(1, 7) + recentPager(1) });
    const testRun = run(recentWindow);
    await expect(testRun.promise).rejects.toMatchObject({
      reason: "DISCOVERY_UNPROVEN",
    });
    expect(testRun.write).not.toHaveBeenCalled();
    expect(requests.some(isDetails)).toBe(false);
  });

  test("independent zero year count and a historical day are distinct proven complete results", async () => {
    respond = () => ({ html: count(0) });
    const empty = await run().promise;
    expect(empty).toMatchObject({
      disposition: "complete",
      coverage: { termination: "EMPTY_YEAR" },
      outcomes: [],
    });
    jest.restoreAllMocks();
    context = await browser.newContext({
      offline: true,
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: isList(url)
          ? count(2) + card(2, 2) + card(3, 1)
          : conventional(url).html,
      });
    });
    jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
    const historical = await run({
      startDate: "2026-09-01",
      endDate: "2026-09-01",
    }).promise;
    expect(historical).toMatchObject({
      disposition: "complete",
      coverage: { termination: "YEAR_COUNT", outsideWindowCount: 1 },
      selected: [{ orderId: id(3), orderDate: "2026-09-01" }],
    });
  }, 25000);

  test.each([
    ["missing Next and count", card(1), "DISCOVERY_UNPROVEN"],
    [
      "contradictory disabled Next",
      card(1) + end.replace("Next", '<a href="?page=2">Next</a>'),
      "DISCOVERY_UNPROVEN",
    ],
    [
      "unsupported filter value",
      count(1).replace("year-2026", "year-2025") + card(1),
      "DISCOVERY_UNPROVEN",
    ],
    ["skip a page", card(1) + next(2), "DISCOVERY_UNPROVEN"],
    ["repeat the first page", card(1) + next(0), "DISCOVERY_UNPROVEN"],
    [
      "offset skipping records",
      card(1) + next(1).replace("page=1", "startIndex=10"),
      "DISCOVERY_UNPROVEN",
    ],
    [
      "unsafe Next",
      card(1) +
        next(1).replace(
          "?timeFilter",
          "https://example.invalid/your-orders/orders?timeFilter",
        ),
      "ROUTE_UNSAFE",
    ],
    [
      "year counts disagree with observed",
      count(2) + card(1) + end,
      "DISCOVERY_UNPROVEN",
    ],
    [
      "same identity appears twice",
      card(1) + card(1) + end,
      "DISCOVERY_UNPROVEN",
    ],
    [
      "conflicting identity/date",
      card(1) + card(1, 2) + end,
      "DISCOVERY_UNPROVEN",
    ],
    [
      "unknown order wrapper",
      card(1) +
        card(2).replace('class="order-card"', 'class="unknown-card"') +
        end,
      "DISCOVERY_UNPROVEN",
    ],
    [
      "a card hides its facts",
      card(1) +
        card(2).replace('class="order-card"', 'class="order-card" hidden') +
        end,
      "DISCOVERY_UNPROVEN",
    ],
    [
      "a card has no placed date",
      card(1).replace("Order placed", "Undated") + end,
      "DISCOVERY_UNPROVEN",
    ],
    [
      "a subscription charge date is not an order placement date",
      count(2) +
        card(1) +
        card(2, 1).replace("Order placed", "Subscription charged on") +
        end,
      "DISCOVERY_UNPROVEN",
    ],
    [
      "an older unrelated card has unsupported list-total facts",
      card(1) + card(2, 1, "", "", "Total unavailable") + end,
      "DISCOVERY_UNPROVEN",
    ],
    [
      "voucher linked to foreign identity",
      voucher(1, 99) + end,
      "ROUTE_UNSAFE",
    ],
  ])(
    "fails globally before detail on %s",
    async (_label, html, reason) => {
      respond = () => ({ html });
      const testRun = run();
      await expect(testRun.promise).rejects.toMatchObject({ reason });
      expect(testRun.write).not.toHaveBeenCalled();
      expect(requests.some(isDetails)).toBe(false);
    },
    12000,
  );

  test.each([1, 3])(
    "rejects the page ceiling even when the first page is dated on day %i",
    async (firstDay) => {
      respond = (url) => {
        const cursor = Number(url.searchParams.get("page") ?? "0");
        return {
          html:
            card(cursor + 1, cursor === 0 ? firstDay : 1) + next(cursor + 1),
        };
      };
      const testRun = run();
      await expect(testRun.promise).rejects.toMatchObject({
        reason: "PAGE_CAP_REACHED",
      });
      expect(requests.filter(isList)).toHaveLength(20);
      expect(requests.some(isDetails)).toBe(false);
      expect(testRun.write).not.toHaveBeenCalled();
    },
    45000,
  );

  test("keeps the conservative exactly-50 candidate limit, including unresolved candidates", async () => {
    respond = () => ({
      html: Array.from({ length: 50 }, (_, n) => voucher(n + 1)).join("") + end,
    });
    const testRun = run();
    await expect(testRun.promise).rejects.toMatchObject({
      reason: "ORDER_CAP_REACHED",
    });
    expect(requests.some(isDetails)).toBe(false);
    expect(testRun.write).not.toHaveBeenCalled();
  }, 45000);

  test("a smaller selected ceiling still refuses an omitted extra candidate", async () => {
    respond = () => ({ html: count(2) + voucher(1) + card(2) + end });
    const testRun = run({ maxOrders: 1 });
    await expect(testRun.promise).rejects.toMatchObject({
      reason: "ORDER_CAP_REACHED",
    });
    expect(requests.some(isDetails)).toBe(false);
  }, 12000);

  test.each([
    ["challenge", { redirect: "/ap/signin" }, "AUTHENTICATION_REQUIRED"],
    [
      "identity exit",
      { redirect: "/gp/your-account/order-details?orderID=" + id(99) },
      "ROUTE_UNSAFE",
    ],
    [
      "unsafe origin",
      { redirect: "https://example.invalid/path" },
      "ROUTE_UNSAFE",
    ],
    [
      "contradicted display identity",
      { html: "<h2>Transaction details</h2><div>Order # " + id(99) + "</div>" },
      "ROUTE_UNSAFE",
    ],
    ["server failure", { status: 503 }, "SYSTEMIC_FAILURE"],
  ] as const)(
    "refuses a partially validated batch after a %s",
    async (_label, response, reason) => {
      respond = (url) => {
        if (isList(url)) return { html: card(1) + voucher(2) + end };
        if (url.pathname === "/pay/transaction-details") return response;
        if (url.pathname === "/ap/signin")
          return { html: "<input id=ap_email>" };
        return conventional(url);
      };
      const testRun = run();
      await expect(testRun.promise).rejects.toMatchObject({ reason });
      expect(
        requests.some((url) => url.searchParams.get("orderID") === id(1)),
      ).toBe(true);
      expect(testRun.write).not.toHaveBeenCalled();
    },
    22000,
  );

  test("coordinates all independently proven exclusions without navigating wallet, flight or bill routes", async () => {
    const bind = (name: string) =>
      readFileSync(join(__dirname, "fixtures", name), "utf8")
        .replaceAll("2 October 2026", "2 September 2026")
        .replaceAll("FLIGHT_ASIN", FLIGHT_SERVICE_ASIN)
        .replaceAll("SERVICE_ASIN", ALEXA_UPGRADE.asin)
        .replaceAll("SERVICE_SELLER", ALEXA_UPGRADE.sellerId);
    respond = (url) =>
      isList(url)
        ? {
            html:
              count(4) +
              wallet(30) +
              bind("flight-booking-card.html") +
              creditCardBillCard(id(31), "2 September 2026") +
              bind("digital-upgrade-card.html"),
          }
        : { html: bind("digital-upgrade-detail.html") };
    const result = await run().promise;
    expect(result.counts).toEqual({
      selected: 0,
      verified: 0,
      unresolved: 0,
      excluded: 4,
      walletFunding: 1,
      alexaPlusUpgrade: 1,
      flightBooking: 1,
      creditCardBillPayment: 1,
    });
    expect(result.exclusions.map((entry) => entry.reason)).toEqual([
      "WALLET_FUNDING",
      "FLIGHT_BOOKING",
      "CREDIT_CARD_BILL_PAYMENT",
      "ALEXA_PLUS_UPGRADE",
    ]);
    expect(requests.filter(isDetails).map((url) => url.pathname)).toEqual([
      "/your-orders/order-details",
    ]);
  }, 20000);

  test("validates each returned purchase independently and localizes only the actual mismatch", async () => {
    respond = (url) => {
      if (isList(url)) return { html: card(1) + card(2) + end };
      const evidence = conventional(url).html ?? "";
      return {
        html:
          url.searchParams.get("orderID") === id(1)
            ? evidence.replaceAll("1,225.00", "1,230.00")
            : evidence,
      };
    };
    const result = await run().promise;
    expect(result.outcomes).toEqual([
      expect.objectContaining({
        status: "unresolved",
        reason: "TOTAL_MISMATCH",
      }),
      expect.objectContaining({
        status: "verified",
        order: expect.objectContaining({ orderTotal: 1225 }),
      }),
    ]);
  }, 15000);

  const pendingDetail = (url: URL, quantity = "1-2"): Reply => ({
    html: conventional(url).html!.replace(
      '<div data-component="unitPrice">',
      '<div data-component="quantity">' + quantity + '</div><div data-component="unitPrice">',
    ),
  });
  const pendingOutcome = (n: number): object => ({
    orderId: id(n), orderDate: "2026-09-03",
    status: "unresolved", scope: "order", reason: "RETAIL_ITEM_FACTS_UNVERIFIED",
  });
  const shipmentIdentity = '<p>Order # <span>' + id(1) + '</span></p>';

  test.each([
    ["opacity-zero", '<div style="opacity:0">' + shipmentIdentity + '</div>'],
    ["hidden", '<div hidden>' + shipmentIdentity + '</div>'],
    ["accessibility-hidden", '<div aria-hidden="true">' + shipmentIdentity + '</div>'],
    ["clipped", '<div style="width:0; height:0; overflow:hidden">' + shipmentIdentity + '</div>'],
    ["off the visible page", '<div style="position:absolute; left:-9000px">' + shipmentIdentity + '</div>'],
    ["only the label visible", '<p>Order # <span aria-hidden="true">' + id(1) + '</span></p>'],
    ["overlay", '<aside class="a-popover">' + shipmentIdentity + '</aside>'],
    ["historical", '<p><s>Order # ' + id(1) + '</s></p>'],
    ["competing identity owner", '<div data-order-id="' + id(1) + '">' + shipmentIdentity + '</div>'],
  ])("review identity proof rejects a matching identity in %s content", async (_name, identity) => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } :
      { html: shipmentDetail.replace(shipmentIdentity, identity) };
    const testRun = run();
    await expect(testRun.promise).rejects.toMatchObject({ reason: "SYSTEMIC_FAILURE" });
    expect(testRun.write).not.toHaveBeenCalled();
    expect(testRun.reportPending).not.toHaveBeenCalled();
    expect(testRun.fatalReports[0].retail).toMatchObject({
      ownership: { selector: "order-card-component", identityConflict: false },
    });
  });

  test.each([
    '<header><span>Order</span> <span>ID</span><b>: </b><strong>' + id(1) + '</strong></header>',
    '<div><span>Or</span><b>der # </b><span>' + id(1).slice(0, 4) + '</span><em>' + id(1).slice(4) + '</em></div>',
  ])("review identity proof accepts a legitimate inline label %#", async (identity) => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } :
      { html: shipmentDetail.replace(shipmentIdentity, identity) };
    expect((await run().promise).outcomes).toMatchObject([{ status: "verified", order: { orderTotal: 45 } }]);
  });

  test.each([
    '<div hidden>Order # ' + id(17) + '</div>',
    '<div aria-hidden="true"><span>Order # </span><b>' + id(17).slice(0, 4) + '</b><em>' + id(17).slice(4) + '</em></div>',
    '<div hidden data-order-id="' + id(17) + '"></div>',
  ])("review identity proof preserves rejection of a concealed conflict %#", async (conflict) => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } :
      { html: shipmentDetail.replace(shipmentIdentity, shipmentIdentity + conflict) };
    const testRun = run();
    await expect(testRun.promise).rejects.toMatchObject({ reason: "ROUTE_UNSAFE" });
    expect(testRun.write).not.toHaveBeenCalled();
  });

  test("review identity proof still requires visibility after the initial detail check", async () => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } : { html: shipmentDetail };
    const page = await context.newPage();
    const original = page.evaluate.bind(page);
    jest.spyOn(page, "evaluate").mockImplementation(async (fn, argument) => {
      const result = await original(fn, argument);
      if (result && typeof result === "object" && "documentTime" in result && !("rows" in result)) {
        await original(() => document.querySelector("p")?.setAttribute("aria-hidden", "true"));
      }
      return result;
    });
    const testRun = run();
    await expect(testRun.promise).rejects.toMatchObject({ reason: "SYSTEMIC_FAILURE" });
    expect(testRun.write).not.toHaveBeenCalled();
  });

  test.each([
    ["blank badge and hidden sibling attribute", blankQuantity + '<span data-qty="2" hidden></span>', ""],
    ["absent badge and visible sibling attribute", '<span data-quantity="2"></span>', ""],
    ["blank badge and a row attribute", blankQuantity, ' data-quantity="2"'],
    ["absent badge and a row attribute", "", ' data-qty="2"'],
    ["blank badge and a named selection control", blankQuantity + '<select hidden name="quantity"><option selected>2</option></select>', ""],
    ["absent badge and a labelled control", '<input hidden aria-label="Quantity" value="2">', ""],
    ["blank badge and an inert attribute declaration", blankQuantity + '<template><span data-qty="2"></span></template>', ""],
    ["absent badge and excess alternate declarations", '<span data-qty="2"></span>'.repeat(9), ""],
    ["explicit quantity and a contradictory attribute", '<div data-component="quantity">1</div><span data-qty="2"></span>', ""],
  ])("review quantity proof keeps %s pending despite matching arithmetic", async (_name, quantity, rowAttrs) => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } : {
      html: shipmentDetail.replace(blankQuantity, quantity)
        .replace('<div class="a-fixed-left-grid">', '<div class="a-fixed-left-grid"' + rowAttrs + '>'),
    };
    const testRun = run();
    expect((await testRun.promise).outcomes).toEqual([pendingOutcome(1)]);
    expect(testRun.reportPending).toHaveBeenCalledWith(expect.objectContaining({
      retail: expect.objectContaining({
        field: "quantity",
        quantityEvidence: expect.objectContaining({ state: "present-unusable" }),
      }),
    }));
    expect(testRun.fatalReports).toHaveLength(0);
  });

  test("review quantity proof ignores pack size and unrelated numeric metadata", async () => {
    const html = shipmentDetail.replace(blankQuantity,
      blankQuantity + '<span data-pack-size="6">6-pack</span><span data-count="2" aria-label="Pack size"></span>');
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } : { html };
    expect((await run().promise).outcomes).toMatchObject([{
      status: "verified", order: { items: [{ quantity: 1, itemTotal: 42.5 }] },
    }]);
  });

  test.each([
    ["shipment wrapper with omitted badge", shipmentDetail.replace(blankQuantity, "")],
    ["blank slot without an order-card wrapper", shipmentDetail.replace(shipmentCard, "<div>")],
    ["shipment wrapper and blank slot together", shipmentDetail],
    ["shipment wrapper and bare slot", shipmentDetail.replace(blankQuantity, '<div data-component="quantity"></div>')],
    ["different intervening wrappers and explicit quantity", shipmentDetail
      .replace('<div class="fictional-shipment-shell">', "<div><article><aside>")
      .replace("</section>\n      </div>", "</section></aside></article></div>")
      .replace(blankQuantity, '<div data-component="quantity">Qty 1.0</div>')],
  ])("verifies %s through resilient discovery, extraction and reconciliation", async (_name, html) => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } : { html };
    const testRun = run();
    const result = await testRun.promise;
    expect(result.disposition).toBe("complete");
    expect(result.outcomes).toMatchObject([{
      status: "verified", order: {
        orderTotal: 45, currency: "INR",
        items: [{ lineIndex: 0, asin: "B000000501", quantity: 1, unitPrice: 42.5, itemTotal: 42.5 }],
        adjustments: [{ type: "marketplace_fee", amount: 4 }, { type: "promotion", amount: -1.5 }],
      },
    }]);
    expect(testRun.write).toHaveBeenCalledTimes(1);
    expect(testRun.reportPending).not.toHaveBeenCalled();
    expect(testRun.fatalReports).toHaveLength(0);
  });

  test.each([
    ["slot alone", emptyClassQuantity, 1, 42.5, "₹45.00"],
    ["slot before the explicit badge", emptyClassQuantity + explicitTwo, 2, 85, "₹87.50"],
    ["slot after the explicit badge", explicitTwo + emptyClassQuantity, 2, 85, "₹87.50"],
    ["slot at the declaration limit", explicitTwo.repeat(7) + emptyClassQuantity, 2, 85, "₹87.50"],
  ])("verifies an empty-class quantity %s", async (_name, markup, quantity, itemTotal, grandTotal) => {
    const html = shipmentDetail.replace(blankQuantity, markup)
      .replace("Subtotal:</div><div>₹42.50", "Subtotal:</div><div>₹" + itemTotal.toFixed(2))
      .replace("₹45.00", grandTotal);
    respond = url => isList(url)
      ? { html: card(1, 3, "", "", "Total " + grandTotal) + end }
      : { html };
    const testRun = run();
    const result = await testRun.promise;
    expect(result.disposition).toBe("complete");
    expect(result.outcomes).toMatchObject([{
      status: "verified", order: { items: [{ quantity, unitPrice: 42.5, itemTotal }] },
    }]);
    expect(testRun.write).toHaveBeenCalledTimes(1);
    expect(testRun.reportPending).not.toHaveBeenCalled();
  });

  test.each([
    ["in the row after the slot", shipmentDetail.replace(blankQuantity, emptyClassQuantity + observedQuantityBadge)],
    ["in the row before the slot", shipmentDetail.replace(blankQuantity, observedQuantityBadge + emptyClassQuantity)],
    ["in the image component after the slot", shipmentWithImageBadge(observedQuantityBadge)
      .replace(blankQuantity, "").replace(itemImageComponent, emptyClassQuantity + itemImageComponent)],
    ["in the image component before the slot", shipmentWithImageBadge(observedQuantityBadge)
      .replace(blankQuantity, emptyClassQuantity)],
  ])("retains the observed quantity badge %s", async (_name, detailWithBadge) => {
    const html = detailWithBadge
      .replace("Subtotal:</div><div>₹42.50", "Subtotal:</div><div>₹85.00")
      .replace("₹45.00", "₹87.50")
      .replace('<div data-component="unitPrice">',
        '<div data-component="lineTotal">₹85.00</div><div data-component="unitPrice">');
    respond = url => isList(url)
      ? { html: card(1, 3, "", "", "Total ₹87.50") + end }
      : { html };
    const testRun = run();
    const result = await testRun.promise;
    expect(result.disposition).toBe("complete");
    expect(result.outcomes).toMatchObject([{
      status: "verified",
      order: { orderTotal: 87.5, items: [{ quantity: 2, unitPrice: 42.5, itemTotal: 85 }] },
    }]);
    expect(testRun.write).toHaveBeenCalledTimes(1);
    expect(testRun.reportPending).not.toHaveBeenCalled();
    expect(testRun.fatalReports).toHaveLength(0);
  });

  test.each([
    ["a hidden badge in the image component", shipmentWithImageBadge(
      observedQuantityBadge.replace('class="od-item-view-qty"', 'class="od-item-view-qty" hidden'),
    ).replace(blankQuantity, emptyClassQuantity), "RETAIL_QUANTITY_FORMAT", 2],
    ["a hidden value in the badge", shipmentDetail.replace(blankQuantity,
      emptyClassQuantity + observedQuantityBadge.replace("<span>", "<span hidden>"),
    ), "RETAIL_QUANTITY_FORMAT", 2],
    ["conflicting badges in the image component and row", shipmentWithImageBadge(observedQuantityBadge)
      .replace(blankQuantity, emptyClassQuantity + observedQuantityBadge.replace(">2<", ">1<")),
      "RETAIL_QUANTITY_CONFLICT", 3],
  ])("does not verify the observed quantity layout with %s", async (_name, html, reason, rootCount) => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } : { html };
    const testRun = run();
    expect((await testRun.promise).outcomes).toEqual([pendingOutcome(1)]);
    expect(testRun.reportPending).toHaveBeenCalledWith(expect.objectContaining({
      retail: expect.objectContaining({
        field: "quantity", reason, quantityEvidence: { state: "present-unusable", rootCount },
      }),
    }));
    expect(testRun.fatalReports).toHaveLength(0);
  });

  test("preserves repeated ASINs, zero lines and explicit quantity across multiple shipment grids", async () => {
    const additionalRow = (quantity: string, amount: number): string =>
      '<div class="a-fixed-left-grid"><div data-component="itemTitle">' +
      '<a href="/dp/B000000501">Another fictional item</a></div>' + quantity +
      '<div data-component="unitPrice">INR ' + amount + '</div></div>';
    const html = shipmentDetail.replace("₹45.00", "₹51.00").replace("Subtotal:</div><div>₹42.50", "Subtotal:</div><div>₹48.50")
      .replace('</section>\n      </div>', '</section></div><section data-component="shipmentsLeftGrid">' +
        '<div data-component="purchasedItems">' + additionalRow('<span data-component="quantity">2</span>', 3) +
        additionalRow("", 0) + '</div></section>');
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹51.00") + end } : { html };
    const result = await run().promise;
    expect(result.outcomes).toMatchObject([{ status: "verified", order: { items: [
      { lineIndex: 0, asin: "B000000501", quantity: 1, itemTotal: 42.5 },
      { lineIndex: 1, asin: "B000000501", quantity: 2, itemTotal: 6 },
      { lineIndex: 2, asin: "B000000501", quantity: 1, itemTotal: 0 },
    ] } }]);
  });

  test.each([
    ["wrong wrapper identity", shipmentDetail.replace(shipmentCard, '<div data-component="orderCard" data-order-id="' + id(17) + '">'), "ROUTE_UNSAFE", undefined],
    ["competing rendered identity", shipmentDetail.replace(shipmentCard, 'Order # ' + id(17) + shipmentCard), "ROUTE_UNSAFE", undefined],
    ["missing rendered identity", shipmentDetail.replace('<p>Order # <span>' + id(1) + '</span></p>', ""), "SYSTEMIC_FAILURE", "order-card-component"],
    ["nested wrapper", shipmentDetail.replace(shipmentCard, shipmentCard.repeat(2)), "SYSTEMIC_FAILURE", "order-card-component"],
    ["competing wrapper", shipmentDetail.replace("</body>", shipmentCard + "</div></body>"), "SYSTEMIC_FAILURE", "order-card-component"],
    ["legacy card ancestor behind the semantic wrapper", shipmentDetail.replace(shipmentCard, '<div class="order-card">' + shipmentCard), "SYSTEMIC_FAILURE", "legacy-order-card"],
    ["dialog ancestor behind the semantic wrapper", shipmentDetail.replace(shipmentCard, '<div role="dialog">' + shipmentCard), "SYSTEMIC_FAILURE", "dialog"],
    ["popover inside a row", shipmentDetail.replace(blankQuantity, '<aside popover>' + blankQuantity + "</aside>"), "SYSTEMIC_FAILURE", "popover"],
    ["summary ancestor", shipmentDetail.replace(shipmentCard, '<div data-component="paymentSummary">' + shipmentCard), "SYSTEMIC_FAILURE", "payment-summary"],
    ["summary inside the wrapper", shipmentDetail.replace(shipmentCard, shipmentCard + '<aside data-component="orderSummary">Fictional summary</aside>'), "SYSTEMIC_FAILURE", "order-summary"],
    ["unrecognized shipment structure", shipmentDetail.replace("shipmentsLeftGrid", "unrecognizedGrid"), "SYSTEMIC_FAILURE", "order-card-component"],
    ["unowned field between the wrapper and shipment", shipmentDetail.replace(shipmentCard, shipmentCard + '<div data-component="unitPrice">₹0</div>'), "SYSTEMIC_FAILURE", undefined],
    ["unowned decorative-looking slot", shipmentDetail.replace(shipmentCard, shipmentCard + emptyClassQuantity), "SYSTEMIC_FAILURE", undefined],
    ["unowned link between the wrapper and shipment", shipmentDetail.replace(shipmentCard, shipmentCard + '<a href="/dp/B000000502">Unowned fictional item</a>'), "SYSTEMIC_FAILURE", undefined],
    ["extra zero-priced row", shipmentDetail.replace(blankQuantity, blankQuantity + '</div><div class="a-fixed-left-grid"><div data-component="unitPrice">₹0</div>'), "SYSTEMIC_FAILURE", undefined],
  ])("keeps %s fatal and vetoes an earlier verified order", async (_name, html, reason, selector) => {
    respond = url => isList(url) ? { html: card(1) + card(2) + end } :
      url.searchParams.get("orderID") === id(1) ? conventional(url) : { html: html.replaceAll(id(1), id(2)) };
    const testRun = run();
    await expect(testRun.promise).rejects.toMatchObject({ reason });
    expect(testRun.write).not.toHaveBeenCalled();
    expect(testRun.reportPending).not.toHaveBeenCalled();
    expect(testRun.fatalReports).toHaveLength(1);
    expect(testRun.fatalReports[0].order).toMatchObject({ orderId: id(2), orderIndex: 1 });
    if (selector) {
      expect(testRun.fatalReports[0].retail).toMatchObject({
        reason: "RETAIL_FIELDS_UNOWNED",
        ownership: { selector, depth: expect.any(Number), identityConflict: false },
      });
    }
  });

  test("retains the scope-level conflict flag if the wrapper changes after detail identity proof", async () => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } : { html: shipmentDetail };
    const page = await context.newPage();
    const original = page.evaluate.bind(page);
    jest.spyOn(page, "evaluate").mockImplementation(async (fn, argument) => {
      const result = await original(fn, argument);
      if (result && typeof result === "object" && "documentTime" in result && !("rows" in result)) {
        await original((foreignId) => document.querySelector('[data-component="orderCard"]')
          ?.setAttribute("data-order-id", foreignId), id(17));
      }
      return result;
    });
    const testRun = run();
    await expect(testRun.promise).rejects.toMatchObject({ reason: "SYSTEMIC_FAILURE" });
    expect(testRun.fatalReports[0].retail).toMatchObject({
      ownership: {
        selector: "order-card-component", relation: "ancestor", component: "purchased-items",
        identityConflict: true,
      },
    });
    expect(testRun.write).not.toHaveBeenCalled();
  });

  test.each([
    ["arbitrary blank span", '<span data-component="quantity"></span>'],
    ["hidden root", '<div data-component="quantity" hidden></div>'],
    ["aria-hidden root", '<div data-component="quantity" aria-hidden="true"></div>'],
    ["offscreen root", '<div data-component="quantity" class="a-offscreen"></div>'],
    ["hidden text", '<div data-component="quantity"><span hidden>2</span></div>'],
    ["hidden label", '<div data-component="quantity"><span hidden aria-label="2"></span></div>'],
    ["unknown markup", '<div data-component="quantity"><em></em></div>'],
    ["inert markup", '<div data-component="quantity"><template><span>2</span></template></div>'],
    ["quantity inside a template", '<template><template><div data-component="quantity">2</div></template></template>'],
    ["quantity inside a second inert root", blankQuantity + '<template><div data-component="quantity">2</div></template>'],
    ["input declaration", '<div data-component="quantity"><input type="hidden" value="2"></div>'],
    ["standalone quantity input", '<input type="hidden" name="quantity" value="2">'],
    ["alternate attribute", '<div data-component="quantity" data-qty="2"></div>'],
    ["indirect label", '<div data-component="quantity" aria-labelledby="fictional"></div><span id="fictional" hidden>2</span>'],
    ["explicit blank plus a second root", blankQuantity + blankQuantity],
    ["nested quantity root", '<div data-component="quantity"><span data-component="quantity">1</span></div>'],
    ["truncated blank text", '<div data-component="quantity">' + " ".repeat(201) + "</div>"],
    ["truncated root count", blankQuantity.repeat(9)],
    ["malformed explicit data", '<div data-component="quantity">1-2</div>'],
    ["contradictory explicit data", '<div data-component="quantity" aria-label="2">1</div>'],
  ])("keeps %s pending even when defaulting to one would reconcile", async (_name, quantity) => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } :
      { html: shipmentDetail.replace(blankQuantity, quantity) };
    const testRun = run();
    expect((await testRun.promise).outcomes).toEqual([pendingOutcome(1)]);
    expect(testRun.reportPending).toHaveBeenCalledWith(expect.objectContaining({
      retail: expect.objectContaining({
        field: "quantity", quantityEvidence: { state: "present-unusable", rootCount: expect.any(Number) },
      }),
    }));
  });

  test.each([
    ["malformed explicit data", emptyClassQuantity + '<span data-component="quantity">1-2</span>', 2],
    ["hidden explicit data", emptyClassQuantity + '<span data-component="quantity" hidden>1</span>', 2],
    ["conflicting explicit data", emptyClassQuantity + explicitOne + explicitTwo, 3, "RETAIL_QUANTITY_CONFLICT"],
    ["two empty-class slots", emptyClassQuantity.repeat(2) + explicitOne, 3],
    ["mixed bare and empty-class slots", emptyClassQuantity + '<div data-component="quantity"></div>' + explicitOne, 3],
    ["nonempty class", emptyClassQuantity.replace('class=""', 'class="unknown"') + explicitOne, 2],
    ["whitespace-only class", emptyClassQuantity.replace('class=""', 'class=" "') + explicitOne, 2],
    ["unexpected attribute", emptyClassQuantity.replace('class=""', 'class="" data-note=""') + explicitOne, 2],
    ["nonblank child", emptyClassQuantity.replace("</div>", "<em>unknown</em></div>") + explicitOne, 2],
    ["non-ASCII whitespace text", emptyClassQuantity.replace("</div>", "&nbsp;</div>") + explicitOne, 2],
    ["generated content", emptyClassQuantity + explicitOne + '<style>[data-component="quantity"][class=""]::before { content: "2"; }</style>', 2],
    ["hidden slot", emptyClassQuantity.replace('class=""', 'class="" hidden') + explicitOne, 2],
    ["nested slot", explicitOne.replace("</div>", emptyClassQuantity + "</div>"), 2],
    ["alternate sibling", emptyClassQuantity + explicitOne + '<span data-qty="1"></span>', 3, "RETAIL_QUANTITY_FORMAT", false, 1],
    ["inert declaration", emptyClassQuantity + explicitOne + '<template>' + explicitOne + '</template>', 3, "RETAIL_QUANTITY_FORMAT", false, 1],
    ["sole active declaration is inert", emptyClassQuantity + '<template>' + explicitOne + '</template>', 2, "RETAIL_QUANTITY_FORMAT", false, 1],
    ["blank text above the limit", emptyClassQuantity.replace("</div>", " ".repeat(201) + "</div>") + explicitOne, 2, "RETAIL_QUANTITY_FORMAT", true],
    ["raw declarations above the limit", explicitOne.repeat(8) + emptyClassQuantity, 9, "RETAIL_QUANTITY_FORMAT", true],
    ["explicit representations above the limit", emptyClassQuantity +
      '<div data-component="quantity">1' + '<span aria-label="1"></span>'.repeat(8) + '</div>', 2, "RETAIL_QUANTITY_FORMAT", true],
    ["incomplete template scan", emptyClassQuantity + explicitOne + "<template>" + "<i></i>".repeat(101) + "</template>", 2, "RETAIL_QUANTITY_FORMAT", true],
  ])("keeps %s pending with an otherwise reconcilable quantity", async (
    _name, quantity, rootCount, reason = "RETAIL_QUANTITY_FORMAT", omitted = false, blockedCount?: number,
  ) => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } :
      { html: shipmentDetail.replace(blankQuantity, quantity) };
    const testRun = run();
    expect((await testRun.promise).outcomes).toEqual([pendingOutcome(1)]);
    expect(testRun.reportPending).toHaveBeenCalledWith(expect.objectContaining({
      retail: expect.objectContaining({
        field: "quantity", reason, quantityEvidence: { state: "present-unusable", rootCount },
        ...(omitted ? { omitted: true } : {}),
        ...(blockedCount !== undefined ? { blockedCount } : {}),
      }),
    }));
    expect(testRun.fatalReports).toHaveLength(0);
  });

  test("does not treat a slot in an ordinary purchased-items row as decorative", async () => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } : {
      html: shipmentDetail.replace(shipmentCard, "<div>").replace("shipmentsLeftGrid", "fictionalGrid")
        .replace(blankQuantity, emptyClassQuantity + explicitOne),
    };
    const testRun = run();
    expect((await testRun.promise).outcomes).toEqual([pendingOutcome(1)]);
    expect(testRun.reportPending).toHaveBeenCalledWith(expect.objectContaining({
      retail: expect.objectContaining({
        reason: "RETAIL_QUANTITY_FORMAT", quantityEvidence: { state: "present-unusable", rootCount: 2 },
      }),
    }));
  });

  test("vetoes publication when the detail scan exceeds its traversal bound", async () => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } : {
      html: shipmentDetail.replace(blankQuantity, emptyClassQuantity + explicitOne + "<i></i>".repeat(24001)),
    };
    const testRun = run();
    await expect(testRun.promise).rejects.toMatchObject({ reason: "ROUTE_UNSAFE" });
    expect(testRun.write).not.toHaveBeenCalled();
    expect(testRun.reportPending).not.toHaveBeenCalled();
  });

  test.each([
    ["absent", shipmentDetail.replace(blankQuantity, "").replace("INR 42.50", "INR 42.51"), "RETAIL_PRICE_CONFLICT", 0],
    ["provably-empty", shipmentDetail.replace(blankQuantity, emptyClassQuantity)
      .replace("INR 42.50", "INR 42.51"), "RETAIL_PRICE_CONFLICT", 1],
    ["explicit-valid", shipmentDetail.replace(blankQuantity, '<div data-component="quantity">1</div>')
      .replace("INR 42.50", "Line total: INR 42.50"), "RETAIL_PRICE_FORMAT", 1],
    ["provably-empty", shipmentDetail.replace(blankQuantity, blankQuantity +
      '<div data-component="lineTotal">₹42.51</div>'), "RETAIL_LINE_TOTAL_CONFLICT", 1],
    ["explicit-valid", shipmentDetail.replace(blankQuantity, explicitOne + emptyClassQuantity +
      '<div data-component="lineTotal">₹42.51</div>'), "RETAIL_LINE_TOTAL_CONFLICT", 2],
  ])("retains quantity state %s when independent price evidence fails", async (state, html, reason, rootCount) => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } : { html };
    const testRun = run();
    expect((await testRun.promise).outcomes).toEqual([pendingOutcome(1)]);
    expect(testRun.reportPending).toHaveBeenCalledWith(expect.objectContaining({
      retail: expect.objectContaining({ reason, quantityEvidence: { state, rootCount } }),
    }));
  });

  test("a proven empty badge cannot override the independent Grand Total reconciliation", async () => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹45.00") + end } :
      { html: shipmentDetail.replace(blankQuantity, emptyClassQuantity).replace("₹45.00", "₹45.02") };
    const result = await run().promise;
    expect(result.outcomes).toMatchObject([{ status: "unresolved", reason: "TOTAL_MISMATCH" }]);
  });

  test("mixed orders retain separately attributed pending evidence before resetting the trace", async () => {
    respond = url => isList(url) ? { html: card(1) + card(2, 3, "", "", "Total ₹45.00") + card(3) + end } :
      url.searchParams.get("orderID") === id(2) ? {
        html: shipmentDetail.replace(id(1), id(2)).replace(blankQuantity, emptyClassQuantity + explicitOne),
      } :
      pendingDetail(url, url.searchParams.get("orderID") === id(1) ? "1-2" : "Qty: 3.5");
    const testRun = run();
    const result = await testRun.promise;
    expect(result.disposition).toBe("partial");
    expect(result.counts).toMatchObject({ selected: 3, verified: 1, unresolved: 2, excluded: 0 });
    expect(result.outcomes).toEqual([
      pendingOutcome(1), expect.objectContaining({ orderId: id(2), status: "verified" }), pendingOutcome(3),
    ]);
    expect(result.outcomes[1]).toMatchObject({ order: { items: [{ quantity: 1, itemTotal: 42.5 }] } });
    expect(testRun.write).toHaveBeenCalledTimes(1);
    expect(testRun.reportPending.mock.calls.map(([report]) => report)).toMatchObject([
      { order: { orderId: id(1), orderIndex: 0 }, pending: { reason: "RETAIL_ITEM_FACTS_UNVERIFIED",
        detailTotal: { expectedOrderId: id(1), actualOrderId: id(1), actualTotalsPaise: [122500] },
        navigation: expect.arrayContaining([expect.objectContaining({ event: "response", status: 200 })]) },
        retail: { rowIndex: 0, rowCount: 1, expected: "positive-integer", actual: [{ excerpt: "1-2" }] } },
      { order: { orderId: id(3), orderIndex: 2 },
        retail: { rowIndex: 0, actual: [{ excerpt: "Qty: 3.5" }] } },
    ]);
    expect(testRun.fatalReports).toHaveLength(0);
  });

  test("missing price stays pending when a fabricated zero would reconcile, using the protected writer", async () => {
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹0.00") + end } : {
      html: "<div>Order # " + id(1) + '</div><div id="od-subtotals"><div class="a-row">Grand Total ₹0.00</div></div>' +
        '<div data-component="purchasedItems"><div data-component="itemTitle"><a href="/dp/B000000091">Synthetic unpriced product</a></div></div>',
    };
    const directory = await makeTestDirectory("resilient-retail-pending-");
    const reports = join(directory, "failure-reports");
    const reportPending = jest.fn((report: FailureReport) => writeFailureReport(report, reports));
    try {
      const testRun = run({}, undefined, undefined, reportPending);
      const result = await testRun.promise;
      expect(result.disposition).toBe("partial");
      expect(result.counts).toMatchObject({ selected: 1, verified: 0, unresolved: 1 });
      expect(result.outcomes).toEqual([pendingOutcome(1)]);
      expect(testRun.write).toHaveBeenCalledTimes(1);
      expect(testRun.close).toHaveBeenCalledTimes(1);
      const files = await readdir(reports);
      expect(files).toHaveLength(1);
      const report = JSON.parse(await readFile(join(reports, files[0]), "utf8"));
      expect(report).toMatchObject({
        pending: { reason: "RETAIL_ITEM_FACTS_UNVERIFIED" },
        retail: { stage: "retail-field", reason: "RETAIL_PRICE_EVIDENCE_MISSING",
          rowIndex: 0, rowCount: 1, actual: [], expected: "current-inr-unit-price" },
      });
      expect(report.fatal).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 15000);

  test("pending report write failure preserves an all-pending result", async () => {
    respond = url => isList(url) ? { html: card(1) + card(2) + end } : pendingDetail(url);
    const reportPending = jest.fn().mockRejectedValue(new Error("Synthetic private filesystem error"));
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    const testRun = run({}, undefined, undefined, reportPending);
    const result = await testRun.promise;
    expect(result.outcomes).toEqual([pendingOutcome(1), pendingOutcome(2)]);
    expect(testRun.write).toHaveBeenCalledTimes(1);
    expect(log.mock.calls).toEqual(Array(2).fill([
      "Owner-local failure report unavailable; check local permissions and storage (README).",
    ]));
  });

  test("stable line indexes and adjustment signs survive same-ASIN and zero-value rows", async () => {
    const purchase = '<div data-component="purchasedItems">' +
      [["B000000201", "₹600.00"], ["B000000201", "₹620.00"], ["B000000202", "₹0.00"]]
        .map(([asin, amount]) => '<div class="a-fixed-left-grid">' +
          '<div data-component="itemTitle"><a href="/dp/' + asin + '">Fictional item</a></div>' +
          '<div data-component="unitPrice">' + amount + '</div></div>').join("") +
      '</div>';
    respond = url => isList(url) ? { html: card(1) + end } : {
      html: conventional(url).html!.split('<div data-component="purchasedItems">')[0]
        .replace("Marketplace Fee:</div><div>₹5.00", "Marketplace Fee:</div><div>₹6.00")
        .replace('<div class="a-row" id="grand-total-row">',
          '<div class="a-row"><div>Promotion:</div><div>-₹1.00</div></div><div class="a-row" id="grand-total-row">') +
        purchase,
    };
    const result = await run().promise;
    expect(result.outcomes[0]).toMatchObject({
      status: "verified", order: {
        orderTotal: 1225,
        items: [
          { lineIndex: 0, asin: "B000000201", itemTotal: 600 },
          { lineIndex: 1, asin: "B000000201", itemTotal: 620 },
          { lineIndex: 2, asin: "B000000202", itemTotal: 0 },
        ],
        adjustments: [
          { adjustmentIndex: 0, type: "shipping", amount: 0 },
          { adjustmentIndex: 1, type: "marketplace_fee", amount: 6 },
          { adjustmentIndex: 2, type: "promotion", amount: -1 },
        ],
      },
    });
  });

  test("offsetting unit errors cannot pass independent line-total proof", async () => {
    const summary = '<div id="od-subtotals"><div class="a-row">Grand Total ₹30</div></div>';
    const purchase = [["B000000211", "₹11", "₹10"], ["B000000212", "₹19", "₹20"]]
      .map(([asin, unit, total]) => '<div class="a-fixed-left-grid"><div data-component="itemTitle">' +
        '<a href="/dp/' + asin + '">Invented item</a></div><div data-component="unitPrice">' + unit +
        '</div><div data-component="lineTotal">' + total + '</div></div>').join("");
    respond = url => isList(url) ? { html: card(1, 3, "", "", "Total ₹30") + end } :
      { html: summary + '<div data-component="purchasedItems">' + purchase + '</div>' };
    const testRun = run();
    expect((await testRun.promise).outcomes).toEqual([pendingOutcome(1)]);
    expect(testRun.reportPending).toHaveBeenCalledWith(expect.objectContaining({
      retail: expect.objectContaining({ reason: "RETAIL_LINE_TOTAL_CONFLICT", rowIndex: 0,
        expectedValue: 1100, actual: [{ excerpt: "₹10", value: 1000 }] }),
    }));
  });

  test.each([
    ["unsafe final route", "ROUTE_UNSAFE"],
    ["same-order document replacement", "SYSTEMIC_FAILURE"],
    ["closed page", "SYSTEMIC_FAILURE"],
    ["crash", "SYSTEMIC_FAILURE"],
    ["failed main request", "SYSTEMIC_FAILURE"],
    ["rate limited", "SYSTEMIC_FAILURE"],
    ["auth challenge route", "AUTHENTICATION_REQUIRED"],
    ["auth controls on same route", "AUTHENTICATION_REQUIRED"],
    ["auth controls during final health proof", "AUTHENTICATION_REQUIRED"],
    ["late conflicting order identity", "ROUTE_UNSAFE"],
    ["late loss of authoritative total", "SYSTEMIC_FAILURE"],
    ["unexpected proof exception", "SYSTEMIC_FAILURE"],
  ])("vetoes pending on %s", async (fault, reason) => {
    let faultActive = false;
    respond = url => {
      if (isList(url)) return { html: card(1) + end };
      if (faultActive && fault === "failed main request") return { abort: true };
      if (faultActive && fault === "rate limited") return { status: 429 };
      return { html: shipmentDetail.replace(blankQuantity, emptyClassQuantity + '<div data-component="quantity">1-2</div>') };
    };
    const page = await context.newPage();
    const original = page.evaluate.bind(page);
    jest.spyOn(page, "evaluate").mockImplementation(async (fn, argument) => {
      const finalHealth = !!argument && typeof argument === "object" && "authSelector" in argument;
      if (finalHealth && fault === "auth controls during final health proof")
        await original(() => document.body.insertAdjacentHTML("beforeend", '<input id="ap_password">'));
      const result = await original(fn, argument);
      const afterHealthProof = ["unsafe final route", "closed page", "same-order document replacement"].includes(fault);
      const matched = afterHealthProof
        ? finalHealth
        : result && typeof result === "object" && "rows" in result;
      if (!matched) return result;
      faultActive = true;
      if (fault === "unsafe final route")
        await original(() => history.replaceState(null, "", "/unexpected"));
      if (fault === "closed page") await page.close();
      if (fault === "crash") {
        const session = await context.newCDPSession(page);
        const crashed = page.waitForEvent("crash");
        void session.send("Page.crash").catch(() => {});
        await crashed;
      }
      if (fault === "same-order document replacement" || fault === "failed main request" || fault === "rate limited")
        await page.goto(page.url()).catch(() => {});
      if (fault === "auth challenge route")
        await original(() => history.replaceState(null, "", "/ap/signin"));
      if (fault === "auth controls on same route")
        await original(() => document.body.insertAdjacentHTML("beforeend", '<input id="ap_password">'));
      if (fault === "late conflicting order identity")
        await original(() => document.body.insertAdjacentHTML("beforeend", '<div data-order-id="111-0000000-0000033"></div>'));
      if (fault === "late loss of authoritative total")
        await original(() => document.querySelector("#od-subtotals")?.remove());
      if (fault === "unexpected proof exception") throw new Error("Synthetic late browser exception");
      return result;
    });
    const testRun = run();
    await expect(testRun.promise).rejects.toMatchObject({ reason });
    expect(testRun.write).not.toHaveBeenCalled();
    expect(testRun.reportPending).not.toHaveBeenCalled();
    expect(testRun.fatalReports).toHaveLength(1);
    expect(testRun.fatalReports[0].fatal?.exceptions[0]).toBeDefined();
    if (fault === "late loss of authoritative total")
      expect(testRun.fatalReports[0]).toMatchObject({ retail: { actual: [{ excerpt: "1-2" }] } });
  }, 20000);

  test("a fatal order after a verified slot and a pending order vetoes the entire batch", async () => {
    respond = url => {
      if (isList(url)) return { html: card(1, 3, "", "", "Total ₹45.00") + card(2) + card(3) + end };
      const orderId = url.searchParams.get("orderID");
      if (orderId === id(1)) return { html: shipmentDetail.replace(blankQuantity, emptyClassQuantity + explicitOne) };
      if (orderId === id(2)) return pendingDetail(url);
      return { status: 429 };
    };
    const testRun = run();
    await expect(testRun.promise).rejects.toMatchObject({ reason: "SYSTEMIC_FAILURE" });
    expect(testRun.reportPending).toHaveBeenCalledTimes(1);
    expect(testRun.write).not.toHaveBeenCalled();
    expect(testRun.fatalReports[0].order?.orderId).toBe(id(3));
    expect(testRun.fatalReports[0].retail).toBeUndefined();
  });

  test("invalid adjustment evidence is fatal before the retail pending decision", async () => {
    respond = url => isList(url) ? { html: card(1) + end } : {
      html: pendingDetail(url).html!.replace("Marketplace Fee:</div><div>₹5.00", "Marketplace Fee:</div><div>$5.00"),
    };
    const testRun = run();
    await expect(testRun.promise).rejects.toMatchObject({ reason: "SYSTEMIC_FAILURE" });
    expect(testRun.write).not.toHaveBeenCalled();
    expect(testRun.reportPending).not.toHaveBeenCalled();
    expect(testRun.fatalReports[0].failure).toMatchObject({
      stage: "adjustments", reason: "ADJUSTMENT_AMOUNT_INVALID",
    });
  });
});
