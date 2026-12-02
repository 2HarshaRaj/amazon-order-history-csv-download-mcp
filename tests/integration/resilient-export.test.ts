import { existsSync, readFileSync } from "fs";
import { access, readFile, readdir, rm } from "fs/promises";
import { makeTestDirectory } from "../helpers/temp-directory";
import {
  FailureDiagnostics,
  type FailureReport,
  writeDiscoveryDiagnostic,
  writeFailureReport,
  writeResilientRetailDiagnostic,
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

  test("an absent price cannot be synthesized to reconcile a zero order", async () => {
    respond = (url) =>
      isList(url)
        ? { html: card(1, 3, "", "", "Total ₹0.00") + end }
        : {
            html:
              "<div>Order # " +
              id(1) +
              '</div><div id="od-subtotals"><div class="a-row">Grand Total ₹0.00</div></div>' +
              '<div data-component="purchasedItems"><div data-component="itemTitle"><a href="/dp/B000000091">Synthetic unpriced product</a></div></div>',
          };
    const directory = await makeTestDirectory("resilient-retail-fatal-");
    const reports = join(directory, "failure-reports");
    const output = join(
      directory,
      "amazon-resilient-results",
      batchId + ".json",
    );
    const report = jest.fn((diagnostic: ResilientRetailDiagnostic) =>
      writeResilientRetailDiagnostic(diagnostic, reports),
    );
    try {
      const testRun = run({ output }, report);
      await expect(testRun.promise).rejects.toMatchObject({
        reason: "SYSTEMIC_FAILURE",
        message: "SYSTEMIC_FAILURE",
      });
      expect(testRun.close).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledTimes(1);
      expect(testRun.write).not.toHaveBeenCalled();
      await expect(access(output)).rejects.toMatchObject({ code: "ENOENT" });
      const files = await readdir(reports);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^failure-.*\.json$/);
      expect(JSON.parse(await readFile(join(reports, files[0]), "utf8"))).toEqual({
        stage: "retail-dom",
        reason: "RETAIL_PRICE_COUNT",
        rowIndex: 0,
        rowCount: 1,
        itemCount: 1,
        matchCount: 0,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 15000);
});
