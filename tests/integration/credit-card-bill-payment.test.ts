import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { Browser, BrowserContext, chromium } from "playwright";
import { CREDIT_CARD_BILL_ASIN } from "../../src/poc/credit-card-bill-payment";
import {
  runResilientExport,
  type ResilientCliOptions,
} from "../../src/poc/export-json";
import { FailureDiagnostics } from "../../src/poc/failure-diagnostics";
import type { DiscoveryDiagnostic } from "../../src/poc/resilient-discovery-diagnostics";
import {
  closeBrowser,
  closeResilientBrowser,
  extractResilientOrder,
  listOrders,
  listOrdersWithCoverage,
} from "../../src/poc/hardened-index-v3";
import * as discoveryProof from "../../src/poc/resilient-proof";
import {
  billFixtureImage,
  billFixturePixel,
  creditCardBillCard,
} from "../helpers/credit-card-bill-card";

const executablePath = [chromium.executablePath(), "/usr/bin/chromium"].find(
  existsSync,
);
const testBrowser = executablePath ? describe : describe.skip;
const billId = "111-0000000-0000141";
const retailId = "111-0000000-0000142";
const otherId = "111-0000000-0000143";
const date = "3 September 2026";
const bill = creditCardBillCard(billId, date);
const end =
  '<ul class="a-pagination"><li class="a-last a-disabled">Next</li></ul>';
const next = (cursor: number, filter = "year-2026"): string =>
  '<ul class="a-pagination">' +
  (filter === "last30" ? '<li class="a-selected">' + cursor + "</li>" : "") +
  '<li class="a-last"><a href="?timeFilter=' +
  filter +
  "&amp;page=" +
  cursor +
  '">Next</a></li></ul>';
const count = (n: number, filter = "year-2026"): string =>
  filter === "last30"
    ? "<div><span>" +
      n +
      ' orders placed in</span><div><select id="time-filter">' +
      '<option selected value="last30">Last 30 days</option><option value="year-2026">2026</option>' +
      "</select></div></div>"
    : '<span class="num-orders">' +
      n +
      (n === 1 ? " order" : " orders") +
      ' placed in</span><select id="time-filter"><option selected value="' +
      filter +
      '">2026</option></select>';
const detail = readFileSync(
  join(__dirname, "fixtures", "order-detail-in-grand-total.html"),
  "utf8",
);
const batchId = "01234567-89ab-4cde-8f01-234567890abc";
const options: ResilientCliOptions = {
  mode: "resilient",
  batchId,
  startDate: "2026-09-02",
  endDate: "2026-09-03",
  maxOrders: 1,
  output: join(__dirname, "..", "amazon-resilient-results", batchId + ".json"),
};

function merchandise(
  orderId = retailId,
  details = "/your-orders/order-details?orderID=" + orderId,
): string {
  return (
    '<section class="order-card"><div class="order-header">' +
    "<div>Order placed " +
    date +
    "</div><div>Order # <span>" +
    orderId +
    "</span></div>" +
    '<div>Total ₹1,225.00</div><a href="' +
    details +
    '">View order details</a></div>' +
    '<div class="a-fixed-right-grid-inner"><div class="yohtmlc-product-title">' +
    '<a href="/dp/B000000095">Credit Card Bill</a></div>' +
    '<a href="/dp/B000000095"><img width="10" height="10" alt="Invented merchandise"></a>' +
    '<a href="/gp/buyagain" role="button">Buy it again</a></div></section>'
  );
}

testBrowser("credit-card bill list proof with fully offline Chromium", () => {
  let browser: Browser;
  let context: BrowserContext;
  let requests: URL[];
  let renderList: (url: URL) => string;
  let redirectRetail: boolean;

  beforeAll(async () => {
    browser = await chromium.launch({ executablePath, headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });

  beforeEach(async () => {
    requests = [];
    redirectRetail = false;
    renderList = () => bill + end;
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
      if (url.pathname === "/your-orders/orders") {
        await route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: renderList(url),
        });
      } else if (url.pathname === "/gp/your-account/order-details") {
        const id = url.searchParams.get("orderID") ?? retailId;
        if (redirectRetail) {
          await route.fulfill({
            status: 302,
            headers: {
              location:
                "/pay/transaction-details?orderId=" +
                id +
                "&useCase=hfc_credit_card",
            },
          });
        } else {
          await route.fulfill({
            contentType: "text/html; charset=utf-8",
            body: detail.replaceAll("408-0000000-0000015", id),
          });
        }
      } else {
        await route.fulfill({ status: 404, body: "Synthetic route disabled" });
      }
    });
    jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
    jest
      .spyOn(discoveryProof, "currentAmazonDate")
      .mockReturnValue("2026-09-30");
  });

  afterEach(async () => {
    await closeBrowser();
    await context.close();
    jest.restoreAllMocks();
  });

  const strict = (
    trace = new FailureDiagnostics(),
  ): ReturnType<typeof listOrders> =>
    listOrders(options.startDate, options.endDate, options.maxOrders, trace);

  const resilient = (settings: Partial<ResilientCliOptions> = {}) => {
    const write = jest.fn(async () => {});
    const extract = jest.fn(extractResilientOrder);
    const close = jest.fn(closeResilientBrowser);
    const reportDiscovery = jest.fn(
      async (_diagnostic: DiscoveryDiagnostic) => {},
    );
    const result = runResilientExport(
      { ...options, ...settings },
      {
        discover: listOrdersWithCoverage,
        extract,
        close,
        write,
        reportFatal: async ({ discovery }) => {
          if (discovery) await reportDiscovery(discovery);
        },
      },
    );
    return { result, extract, close, write, reportDiscovery };
  };

  test("strict continues past an exclusion-only page and deduplicates proven same-date bills", async () => {
    renderList = (url) =>
      url.searchParams.has("page")
        ? bill + merchandise() + end
        : bill + next(1);
    const trace = new FailureDiagnostics();
    const result = await strict(trace);
    expect(result.orders.map((order) => order.orderId)).toEqual([retailId]);
    expect(result.pagesScanned).toBe(2);
    expect(result.audit.creditCardBillPaymentsExcluded).toBe(1);
    expect(requests.map((url) => url.pathname)).toEqual([
      "/gp/css/order-history",
      "/your-orders/orders",
      "/your-orders/orders",
    ]);
    const events = trace
      .report(new Error("Synthetic"))
      .events.filter(
        (event) => event.reason === "LIST_CREDIT_CARD_BILL_PAYMENT_EXCLUDED",
      );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ count: 1 });
    expect(events[0].orderIndex).toBeUndefined();
    expect(JSON.stringify(events)).not.toMatch(
      /111-0000000|hfc_credit_card|sample-link/,
    );
  });

  test.each(["before", "after", "date mismatch"])(
    "strict rejects conflicting same-identity appearances (%s)",
    async (which) => {
      renderList = (url) => {
        if (!url.searchParams.has("page")) {
          if (which === "before")
            return (
              merchandise(billId).replace(date, "4 September 2026") + next(1)
            );
          return bill + next(1);
        }
        return (
          (which === "date mismatch"
            ? bill.replace(date, "2 September 2026")
            : which === "before"
              ? bill
              : merchandise(billId)) + end
        );
      };
      await expect(strict()).rejects.toMatchObject({
        reason: "LIST_DUPLICATE_CONFLICT",
      });
    },
  );

  test("strict ignores service dates for the merchandise cutoff", async () => {
    const historical = bill.replace(date, "31 August 2026");
    renderList = (url) =>
      url.searchParams.has("page") ? merchandise() + end : historical + next(1);
    const result = await strict();
    expect(result.pagesScanned).toBe(2);
    expect(result.audit.creditCardBillPaymentsExcluded).toBe(0);
    expect(result.orders.map((order) => order.orderId)).toEqual([retailId]);
  });

  test("strict rejects an entirely hidden bill candidate even after selecting merchandise", async () => {
    renderList = () =>
      merchandise() +
      bill.replace(
        '<section class="order-card">',
        '<section class="order-card" hidden>',
      ) +
      end;
    await expect(strict()).rejects.toMatchObject({
      reason: "LIST_CREDIT_CARD_BILL_UNVERIFIED",
    });
  });

  test("resilient partitions an exclusion-only page, an older bill and a purchase at the cap", async () => {
    const inside = creditCardBillCard(billId, "17 September 2026");
    const historical = creditCardBillCard(otherId, "16 September 2026");
    jest
      .spyOn(discoveryProof, "currentAmazonDate")
      .mockReturnValue("2026-09-30");
    renderList = (url) =>
      count(3, "last30") +
      (url.searchParams.has("page")
        ? historical +
          merchandise().replace(date, "17 September 2026") +
          end.replace(
            '<ul class="a-pagination">',
            '<ul class="a-pagination"><li class="a-selected">2</li>',
          )
        : inside + next(1, "last30"));
    const run = resilient({ startDate: "2026-09-17", endDate: "2026-09-30" });
    const result = await run.result;
    expect(result.coverage).toMatchObject({
      pagesScanned: 2,
      observedCount: 3,
      outsideWindowCount: 1,
      orderLimit: 1,
    });
    expect(result.coverage.pages).toEqual([
      { page: 1, records: 1, cursor: null },
      { page: 2, records: 2, cursor: { kind: "page", value: 1 } },
    ]);
    expect(result.schemaVersion).toBe(3);
    expect(result.exclusions).toEqual([
      {
        orderId: billId,
        orderDate: "2026-09-17",
        reason: "CREDIT_CARD_BILL_PAYMENT",
      },
    ]);
    expect(result.selected.map((order) => order.orderId)).toEqual([retailId]);
    expect(result.outcomes).toHaveLength(1);
    expect(result.counts).toEqual({
      selected: 1,
      excluded: 1,
      verified: 1,
      unresolved: 0,
      walletFunding: 0,
      flightBooking: 0,
      alexaPlusUpgrade: 0,
      creditCardBillPayment: 1,
    });
    expect(run.extract).toHaveBeenCalledTimes(1);
    expect(run.close.mock.invocationCallOrder[0]).toBeLessThan(
      run.write.mock.invocationCallOrder[0],
    );
    expect(requests.map((url) => url.pathname)).toEqual([
      "/your-orders/orders",
      "/your-orders/orders",
      "/gp/your-account/order-details",
    ]);
  });

  test("exclusion-only v3 is complete with no merchandise selections, outcomes or details", async () => {
    const run = resilient();
    const result = await run.result;
    expect(result).toMatchObject({
      schemaVersion: 3,
      disposition: "complete",
      selected: [],
      outcomes: [],
      counts: {
        selected: 0,
        excluded: 1,
        verified: 0,
        unresolved: 0,
        creditCardBillPayment: 1,
      },
    });
    expect(run.extract).not.toHaveBeenCalled();
    expect(run.write).toHaveBeenCalledTimes(1);
    expect(requests.map((url) => url.pathname)).toEqual([
      "/your-orders/orders",
    ]);
  });

  test("the bill consumes no ceiling slot and the next merchandise order beyond the cap is fatal", async () => {
    renderList = () => bill + merchandise() + merchandise(otherId) + end;
    const run = resilient();
    await expect(run.result).rejects.toMatchObject({
      reason: "ORDER_CAP_REACHED",
    });
    expect(run.extract).not.toHaveBeenCalled();
    expect(run.write).not.toHaveBeenCalled();
  });

  test("resilient rejects a replayed card across pages and publishes nothing", async () => {
    renderList = (url) =>
      count(2) + (url.searchParams.has("page") ? bill + end : bill + next(1));
    const run = resilient();
    await expect(run.result).rejects.toMatchObject({
      reason: "DISCOVERY_UNPROVEN",
    });
    expect(run.extract).not.toHaveBeenCalled();
    expect(run.write).not.toHaveBeenCalled();
  });

  test("a genuine retail title lookalike stays on the merchandise path despite a generic Pay list link", async () => {
    renderList = () =>
      merchandise(retailId, "/pay/transaction-details?orderId=" + retailId) +
      end;
    const run = resilient();
    const result = await run.result;
    expect(result.counts).toMatchObject({
      selected: 1,
      verified: 1,
      excluded: 0,
      creditCardBillPayment: 0,
    });
    expect(result.outcomes[0]).toMatchObject({
      status: "verified",
      orderId: retailId,
    });
    expect(requests.some((url) => url.pathname.startsWith("/pay/"))).toBe(
      false,
    );
  });

  test("a later transaction-details redirect cannot authorize a list exclusion", async () => {
    renderList = () => merchandise() + end;
    redirectRetail = true;
    const run = resilient();
    await expect(run.result).rejects.toMatchObject({ reason: "ROUTE_UNSAFE" });
    expect(run.extract).toHaveBeenCalledTimes(1);
    expect(run.write).not.toHaveBeenCalled();
  });

  const inCard = (html: string): string =>
    bill.replace("</section>", () => html + "</section>");
  const inHeader = (html: string): string =>
    bill.replace(
      "View order details</a>",
      () => "View order details</a>" + html,
    );
  const inBody = (html: string): string => {
    const open = '<div class="a-fixed-right-grid-inner">';
    return bill.replace(open, () => open + html);
  };

  const minimalBill =
    '<section class="order-card"><header data-component="orderHeader">' +
    "<div>Order placed " +
    date +
    "</div><div>Order # " +
    billId +
    "</div>" +
    '<a href="/pay/transaction-details?orderId=' +
    billId +
    '&amp;useCase=hfc_credit_card">Transaction details</a></header>' +
    '<article><h4 data-component="itemTitle">Credit <strong>Card Bill</strong></h4>' +
    '<button type="button">Pay Bill Again</button></article></section>';
  const extraScript =
    '<script type="text/javascript">/*' + "x".repeat(154388) + "*/</script>";
  const withLargeScript = inBody(
    '<div class="a-box-group a-spacing-base">' + extraScript + "</div>",
  );
  const positives = [
    ["minimal owned facts and a native button", minimalBill],
    [
      "extra outer script and modified widget presentation",
      withLargeScript
        .replace("display: none;", "display: block;")
        .replace(
          "Invented presentation code",
          "Changed invented presentation code",
        ),
    ],
    [
      "extra controls, unlinked graphics and tracking metadata",
      inCard(
        "<button>Other action</button><span>Invented presentation caption</span>" +
          '<img alt="Illustration"><a href="/help?type=about">Help</a>',
      ).replace("ref=fake_ref", "ref=fake_ref&amp;customTracking=synthetic"),
    ],
    [
      "missing scripts and styles",
      bill.replace(/<(script|style)>[^]*?<\/\1>/g, ""),
    ],
    [
      "different paired catalogue links",
      bill.replaceAll(CREDIT_CARD_BILL_ASIN, "B000000095"),
    ],
  ] as const;

  test.each(positives)(
    "strict excludes the bill with %s",
    async (_name, html) => {
      renderList = () => html + end;
      const result = await strict();
      expect(result.audit.creditCardBillPaymentsExcluded).toBe(1);
      expect(result.orders).toEqual([]);
      expect(requests.map((url) => url.pathname)).toEqual([
        "/gp/css/order-history",
        "/your-orders/orders",
      ]);
    },
  );

  test.each(positives)(
    "resilient excludes the bill with %s",
    async (_name, html) => {
      renderList = () => html + end;
      const attempt = resilient();
      const result = await attempt.result;
      expect(result.disposition).toBe("complete");
      expect(result.counts).toMatchObject({
        excluded: 1,
        creditCardBillPayment: 1,
        selected: 0,
      });
      expect(result.exclusions).toEqual([
        {
          orderId: billId,
          orderDate: "2026-09-03",
          reason: "CREDIT_CARD_BILL_PAYMENT",
        },
      ]);
      expect(attempt.extract).not.toHaveBeenCalled();
      expect(attempt.reportDiscovery).not.toHaveBeenCalled();
      expect(requests.map((url) => url.pathname)).toEqual([
        "/your-orders/orders",
      ]);
    },
  );

  const negatives: Array<[string, string, string]> = [
    [
      "generic transaction",
      bill.replace("hfc_credit_card", "hfc_generic"),
      "BILL_TRANSACTION_TYPE",
    ],
    [
      "incorrect identity",
      bill.replace("orderId=" + billId, "orderId=" + otherId),
      "BILL_TRANSACTION_IDENTITY",
    ],
    [
      "duplicate ID alias",
      bill.replace("&amp;idempotencyId=fictional", "&amp;orderID=" + billId),
      "BILL_TRANSACTION_IDENTITY",
    ],
    [
      "duplicate ID value",
      bill.replace("&amp;idempotencyId=fictional", "&amp;orderId=" + billId),
      "BILL_TRANSACTION_IDENTITY",
    ],
    [
      "conflicting order number alias",
      bill.replace(
        "&amp;idempotencyId=fictional",
        "&amp;order_number=" + otherId,
      ),
      "BILL_TRANSACTION_IDENTITY",
    ],
    [
      "duplicate type",
      bill.replace(
        "&amp;idempotencyId=fictional",
        "&amp;useCase=hfc_credit_card",
      ),
      "BILL_TRANSACTION_TYPE",
    ],
    [
      "conflicting type alias",
      bill.replace("&amp;idempotencyId=fictional", "&amp;use_case=hfc_generic"),
      "BILL_TRANSACTION_TYPE",
    ],
    [
      "competing payment type",
      bill.replace(
        "&amp;idempotencyId=fictional",
        "&amp;paymentType=hfc_generic",
      ),
      "BILL_TRANSACTION_TYPE",
    ],
    [
      "foreign details origin",
      bill.replace('href="/pay/', 'href="https://example.invalid/pay/'),
      "BILL_TRANSACTION_ROUTE",
    ],
    [
      "wrong transaction path",
      bill.replace("/pay/transaction-details", "/your-orders/order-details"),
      "BILL_TRANSACTION_ROUTE",
    ],
    [
      "contradictory ingress",
      bill.replace("HFC_ORDER_HISTORY", "INVENTED_OTHER"),
      "BILL_TRANSACTION_INGRESS",
    ],
    [
      "competing retail details",
      inHeader(
        '<a href="/your-orders/order-details?orderID=' +
          billId +
          '">Details</a>',
      ),
      "BILL_DETAILS_OWNERSHIP",
    ],
    [
      "hidden competing transaction",
      inHeader(
        '<a hidden href="/pay/transaction-details?useCase=hfc_generic">Details</a>',
      ),
      "BILL_DETAILS_OWNERSHIP",
    ],
    [
      "hidden details action",
      bill.replace(
        'class="details"',
        'class="details" style="visibility:hidden"',
      ),
      "BILL_DETAILS_OWNERSHIP",
    ],
    [
      "missing pay action",
      bill.replace(/<a class="pay"[^>]*>[^<]*<\/a>/, ""),
      "BILL_PAY_ACTION",
    ],
    [
      "hidden pay action",
      bill.replace('class="pay"', 'class="pay" hidden'),
      "BILL_PAY_ACTION",
    ],
    [
      "transparent pay label",
      bill.replace(
        "Pay Bill Again</a>",
        'Pay <span style="opacity:0">Bill</span> Again</a>',
      ),
      "BILL_PAY_ACTION",
    ],
    [
      "duplicate pay action",
      bill.replace(
        "Pay Bill Again</a>",
        "Pay Bill Again</a><button hidden>Pay Bill Again</button>",
      ),
      "BILL_PAY_ACTION",
    ],
    [
      "foreign pay action",
      bill.replace('href="/apay/', 'href="https://example.invalid/apay/'),
      "BILL_PAY_ACTION",
    ],
    [
      "mismatched product title",
      bill.replace("Credit Card Bill</a>", "Credit Card Billing</a>"),
      "BILL_PRODUCT_TITLE",
    ],
    [
      "transparent title fragment",
      bill.replace(
        "Credit Card Bill</a>",
        'Credit Card <span style="opacity:0">Bill</span></a>',
      ),
      "BILL_PRODUCT_TITLE",
    ],
    [
      "unowned nested bill title and pay action",
      bill.replace(
        'class="a-fixed-right-grid-inner"',
        'class="a-fixed-right-grid-inner order-card"',
      ),
      "BILL_PAY_ACTION",
    ],
    [
      "additional hidden product title",
      inBody(
        '<div hidden class="yohtmlc-product-title">Invented notebook</div>',
      ),
      "BILL_ADDITIONAL_MERCHANDISE",
    ],
    [
      "same title repeated in a separate item",
      inBody('<div data-component="itemTitle">Credit Card Bill</div>'),
      "BILL_ADDITIONAL_MERCHANDISE",
    ],
    [
      "unowned nested merchandise",
      inCard(
        '<div class="order-card"><a href="/gp/aw/d/B000000099">Invented lamp</a></div>',
      ),
      "BILL_ADDITIONAL_MERCHANDISE",
    ],
    [
      "encoded product path",
      inBody('<a hidden href="/%64p%2fB000000095">Invented notebook</a>'),
      "BILL_ADDITIONAL_MERCHANDISE",
    ],
    [
      "unlinked merchandise marker",
      inBody('<div hidden data-asin="B000000095">Invented notebook</div>'),
      "BILL_ADDITIONAL_MERCHANDISE",
    ],
    [
      "additional merchandise container",
      inBody('<div hidden data-component="purchasedItems"></div>'),
      "BILL_ADDITIONAL_MERCHANDISE",
    ],
    [
      "different product image",
      bill.replace(CREDIT_CARD_BILL_ASIN, "B000000095"),
      "BILL_ADDITIONAL_MERCHANDISE",
    ],
    [
      "unrelated buy-again link",
      inBody('<a hidden href="/gp/buyagain">Buy it again</a>'),
      "BILL_ADDITIONAL_MERCHANDISE",
    ],
    [
      "merchandise added to the rendered card by a script",
      inCard(
        '<script>document.querySelector(".order-card").insertAdjacentHTML("beforeend",' +
          '"<div data-asin=B000000095>Invented notebook</div>")</script>',
      ),
      "BILL_ADDITIONAL_MERCHANDISE",
    ],
  ];

  test.each(negatives)("strict rejects %s", async (_name, html) => {
    renderList = () => html + end;
    await expect(strict()).rejects.toMatchObject({
      reason: "LIST_CREDIT_CARD_BILL_UNVERIFIED",
    });
    expect(requests.map((url) => url.pathname)).toEqual([
      "/gp/css/order-history",
      "/your-orders/orders",
    ]);
  });

  test.each(negatives)(
    "resilient reports %s and publishes nothing",
    async (_name, html, predicate) => {
      renderList = () => html + end;
      const attempt = resilient();
      await expect(attempt.result).rejects.toMatchObject({
        reason: "DISCOVERY_UNPROVEN",
      });
      expect(attempt.reportDiscovery).toHaveBeenCalledWith(
        expect.objectContaining({
          stage: "discovery",
          phase: "card",
          page: 1,
          orderId: billId,
          predicate,
        }),
      );
      expect(attempt.extract).not.toHaveBeenCalled();
      expect(attempt.write).not.toHaveBeenCalled();
    },
  );

  test.each([
    [
      "hidden conflicting order identity",
      inCard("<span hidden>Order # " + otherId + "</span>"),
    ],
    [
      "contradictory order data attribute",
      bill.replace(
        '<section class="order-card">',
        '<section class="order-card" data-order-id="' + otherId + '">',
      ),
    ],
    [
      "duplicate placement evidence",
      inHeader("<span hidden>Order placed " + date + "</span>"),
    ],
  ])("keeps shared strict card proof for %s", async (_name, html) => {
    renderList = () => html + end;
    await expect(strict()).rejects.toMatchObject({
      reason: "LIST_CREDIT_CARD_BILL_UNVERIFIED",
    });
  });
  test("fatal bill discovery cannot publish a resilient result", async () => {
    renderList = () =>
      bill.replace("hfc_credit_card", "hfc_generic") + merchandise() + end;
    const run = resilient();
    await expect(run.result).rejects.toMatchObject({
      reason: "DISCOVERY_UNPROVEN",
    });
    expect(run.extract).not.toHaveBeenCalled();
    expect(run.write).not.toHaveBeenCalled();
  });
});
