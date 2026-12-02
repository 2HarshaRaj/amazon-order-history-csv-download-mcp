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
import { syntheticBillWidgetFingerprint } from "../helpers/credit-card-bill-widget";

jest.mock("../../src/poc/credit-card-bill-widget-fingerprint", () => {
  const { syntheticBillWidgetFingerprint } = jest.requireActual<
    typeof import("../helpers/credit-card-bill-widget")
  >("../helpers/credit-card-bill-widget");
  return {
    CREDIT_CARD_BILL_WIDGET_FINGERPRINT: syntheticBillWidgetFingerprint,
  };
});

test("the synthetic widget has its own fingerprint", () => {
  const { CREDIT_CARD_BILL_WIDGET_FINGERPRINT } = jest.requireActual<
    typeof import("../../src/poc/credit-card-bill-widget-fingerprint")
  >("../../src/poc/credit-card-bill-widget-fingerprint");
  expect(syntheticBillWidgetFingerprint.sha256).not.toBe(
    CREDIT_CARD_BILL_WIDGET_FINGERPRINT.sha256,
  );
});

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
    const reportDiscovery = jest.fn(async (_diagnostic: DiscoveryDiagnostic) => {});
    const result = runResilientExport(
      { ...options, ...settings },
      {
        discover: listOrdersWithCoverage,
        extract,
        close,
        write,
        reportDiscovery,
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

  const invalidCases: Array<[string, string]> = [
    [
      "labels and agreeing generic catalogue links",
      bill
        .replaceAll(CREDIT_CARD_BILL_ASIN, "B000000095")
        .replace("hfc_credit_card", "hfc_generic"),
    ],
    [
      "catalogue alone and a generic Pay route",
      bill.replace("hfc_credit_card", "hfc_generic"),
    ],
    [
      "bill type with a substituted catalogue",
      bill.replaceAll(CREDIT_CARD_BILL_ASIN, "B000000095"),
    ],
    [
      "wrong detail order identity",
      bill.replace("orderId=" + billId, "orderId=" + otherId),
    ],
    [
      "duplicate ID aliases",
      bill.replace("&amp;idempotencyId=fictional", "&amp;orderID=" + billId),
    ],
    [
      "duplicate type aliases",
      bill.replace("&amp;idempotencyId=fictional", "&amp;UseCase=hfc_generic"),
    ],
    [
      "a conflicting snake-case type alias",
      bill.replace("&amp;idempotencyId=fictional", "&amp;use_case=hfc_generic"),
    ],
    [
      "competing type",
      bill.replace(
        "&amp;idempotencyId=fictional",
        "&amp;paymentType=hfc_generic",
      ),
    ],
    [
      "detail off origin",
      bill.replace('href="/pay/', 'href="https://example.invalid/pay/'),
    ],
    [
      "wrong transaction path",
      bill.replace("/pay/transaction-details", "/your-orders/order-details"),
    ],
    ["missing pay button", bill.replace(/<a class="pay"[^>]*>[^<]*<\/a>/, "")],
    ["hidden pay button", bill.replace('class="pay"', 'class="pay" hidden')],
    [
      "hidden pay text inside a visible control",
      bill.replace(
        "Pay Bill Again</a>",
        "<span hidden>Pay Bill Again</span></a>",
      ),
    ],
    [
      "extra hidden duplicate pay button",
      bill.replace(
        "Pay Bill Again</a>",
        "Pay Bill Again</a><button hidden>Pay Bill Again</button>",
      ),
    ],
    [
      "additional visible control",
      bill.replace(
        "Pay Bill Again</a>",
        "Pay Bill Again</a><button>Other action</button>",
      ),
    ],
    [
      "hidden details action",
      bill.replace(
        'class="details"',
        'class="details" style="visibility:hidden"',
      ),
    ],
    [
      "missing title",
      bill.replace("Credit Card Bill</a>", "Invented unknown item</a>"),
    ],
    [
      "duplicated stale title",
      bill.replace(
        "Credit Card Bill</a>",
        "Credit Card Bill</a><span hidden>Credit Card Bill</span>",
      ),
    ],
    [
      "hidden image",
      bill.replace(
        'class="bill-image"',
        'class="bill-image" aria-hidden="true"',
      ),
    ],
    [
      "catalogue disagreement",
      bill.replace(CREDIT_CARD_BILL_ASIN, "B000000095"),
    ],
    [
      "mixed purchased item structure",
      bill.replace(
        "Pay Bill Again</a>",
        'Pay Bill Again</a><span hidden data-component="purchasedItems"></span>',
      ),
    ],
    [
      "mixed retail action",
      bill.replace(
        "Pay Bill Again</a>",
        'Pay Bill Again</a><a hidden href="/gp/buyagain">Buy it again</a>',
      ),
    ],
    [
      "mixed invoice outside the body",
      bill.replace(
        "View order details</a>",
        'View order details</a><a href="/invoice">Invoice</a>',
      ),
    ],
    [
      "unsupported payment status",
      bill.replace(
        "Pay Bill Again</a>",
        "Pay Bill Again</a><span>Payment pending</span>",
      ),
    ],
    [
      "unverified script on the pay control",
      bill.replace('class="pay"', 'class="pay" onclick="return false"'),
    ],
    [
      "wrong body owner",
      bill.replace(
        'class="a-fixed-right-grid-inner"',
        'class="a-fixed-right-grid-inner order-card"',
      ),
    ],
    [
      "foreign action destination",
      bill.replace(
        "/apay/dashboardpage/",
        "https://example.invalid/apay/dashboardpage/",
      ),
    ],
    [
      "duplicate header identity evidence",
      bill.replace(
        '<div class="order-header">',
        '<div class="order-header"><span hidden>Order # ' + billId + "</span>",
      ),
    ],
    [
      "duplicate header date evidence",
      bill.replace(
        '<div class="order-header">',
        '<div class="order-header"><span hidden>Order placed ' +
          date +
          "</span>",
      ),
    ],
    [
      "hidden header",
      bill.replace(
        'class="order-header"',
        'class="order-header" aria-hidden="true"',
      ),
    ],
  ];
  test.each(invalidCases)("strict fails closed on %s", async (_name, html) => {
    renderList = () => html + end;
    await expect(strict()).rejects.toMatchObject({
      reason: "LIST_CREDIT_CARD_BILL_UNVERIFIED",
    });
    expect(requests.map((url) => url.pathname)).toEqual([
      "/gp/css/order-history",
      "/your-orders/orders",
    ]);
  });

  const bodyStart = '<div class="a-fixed-right-grid-inner">';
  const inBody = (html: string): string =>
    bill.replace(bodyStart, bodyStart + html);
  const outsideBody = (html: string): string =>
    bill.replace("</section>", html + "</section>");
  const extraImage =
    '<img alt="Invented merchandise" src="' + billFixtureImage + '">';
  const mixedContent: Array<[string, string]> = [
    ["visible unlinked image", inBody(extraImage)],
    ["hidden unlinked image", inBody("<span hidden>" + extraImage + "</span>")],
    [
      "visible merchandise description",
      inBody("<span>Invented cotton notebook cover</span>"),
    ],
    [
      "hidden merchandise description",
      inBody("<span hidden>Invented cotton notebook cover</span>"),
    ],
    ["quantity text", inBody("<span>Qty: 3</span>")],
    ["unit price text", inBody("<span hidden>Unit price: INR 21.00</span>")],
    ["item total text", inBody("<span>Item total: INR 63.00</span>")],
    [
      "extra header control",
      bill.replace(
        "View order details</a>",
        "View order details</a><button>Invented support action</button>",
      ),
    ],
    [
      "extra outside-body control",
      outsideBody("<button hidden>Invented optional action</button>"),
    ],
    [
      "unowned nested merchandise",
      outsideBody(
        '<div class="order-card"><span>Invented camping lamp</span>' +
          extraImage +
          "</div>",
      ),
    ],
    [
      "merchandise inside inert decoration",
      bill.replace(
        "More options</span>",
        "Invented notebook; Qty: 2; INR 9.00</span>",
      ),
    ],
  ];

  test.each(mixedContent)(
    "rejects the reproduced mixed content before exclusion in strict mode (%s)",
    async (_name, html) => {
      renderList = () => html + end;
      await expect(strict()).rejects.toMatchObject({
        reason: "LIST_CREDIT_CARD_BILL_UNVERIFIED",
      });
    },
  );

  test.each(mixedContent)(
    "publishes nothing for the reproduced mixed content (%s)",
    async (_name, html) => {
      renderList = () => html + merchandise() + end;
      const run = resilient();
      await expect(run.result).rejects.toMatchObject({
        reason: "DISCOVERY_UNPROVEN",
      });
      expect(run.extract).not.toHaveBeenCalled();
      expect(run.write).not.toHaveBeenCalled();
    },
  );

  const declaration = bill.replace(
    "(function (placeholder) {",
    "(function (placeholder) {\n  var unexpectedMerchandiseEvidence = null;",
  );

  test.each([
    ["extra executable declaration", declaration],
    [
      "same-length program change",
      bill.replaceAll("sampleItems", "forgedItems"),
    ],
    [
      "same-length comment change",
      bill.replace("Fixture-only", "Fixture-test"),
    ],
    [
      "removed comment",
      bill.replace("  // Fixture-only collapsed widget.\n", ""),
    ],
    [
      "same-length whitespace change",
      bill.replace("  var sampleItems", "\t var sampleItems"),
    ],
    [
      "unsupported script type",
      bill.replace("<script>", '<script type="module">'),
    ],
    ["extra script", bill.replace("</script>", "</script><script></script>")],
    [
      "changed stylesheet selector",
      bill.replace("li:nth-child(n+4)", "li:nth-child(n+5)"),
    ],
    ["extra stylesheet", bill.replace("</style>", "</style><style></style>")],
  ])(
    "requires the exact owned widget script and verified stylesheet (%s)",
    async (_name, html) => {
      expect(html).not.toBe(bill);
      renderList = () => html + end;
      await expect(strict()).rejects.toMatchObject({
        reason: "LIST_CREDIT_CARD_BILL_UNVERIFIED",
      });
    },
  );

  test("an extra executable declaration cannot publish a resilient result", async () => {
    renderList = () => declaration + merchandise() + end;
    const run = resilient();
    await expect(run.result).rejects.toMatchObject({
      reason: "DISCOVERY_UNPROVEN",
    });
    expect(run.extract).not.toHaveBeenCalled();
    expect(run.write).not.toHaveBeenCalled();
  });

  const additionalScripts: [string, string, number][] = [
    ["inside the stack", bill.replace("</script>", "</script><script></script>"), 2],
    ["outside the stack under the card shell", bill.replace(
      '<div class="a-fixed-right-grid-inner">',
      '<div class="a-box-group a-spacing-base"><script type="text/javascript">/*' +
        "x".repeat(154388) + '*/</script></div><div class="a-fixed-right-grid-inner">',
    ), 1],
  ];
  test.each(additionalScripts)("strict rejects the unaccounted-for script %s", async (_name, html) => {
    renderList = () => html + end;
    await expect(strict()).rejects.toMatchObject({ reason: "LIST_CREDIT_CARD_BILL_UNVERIFIED" });
  });
  test.each(additionalScripts)("resilient retains the rejection of the unaccounted-for script %s", async (_name, html, ownedScriptCount) => {
    renderList = () => html + end;
    const attempt = resilient();
    await expect(attempt.result).rejects.toMatchObject({ reason: "DISCOVERY_UNPROVEN" });
    expect(attempt.reportDiscovery).toHaveBeenCalledWith(expect.objectContaining({
      stage: "discovery", phase: "card", page: 1, filter: "year-2026",
      orderId: billId, predicate: "BILL_WIDGET_SCRIPT_COUNT", matchCount: 2, ownedScriptCount,
      ...(ownedScriptCount === 1 ? { unownedScriptBytes: 154392, unownedScriptInCardShell: true } : {}),
    }));
    expect(attempt.extract).not.toHaveBeenCalled();
    expect(attempt.write).not.toHaveBeenCalled();
  });

  test.each([
    [
      "non-bill description",
      bill.replace("Demo **** 0000 - Credit Card", "Invented notebook"),
    ],
    [
      "syntactically valid descriptor in a non-verified slot",
      inBody("<div>Demo **** 0000 - Credit Card</div>"),
    ],
    [
      "extra accessible image text",
      bill.replace("hfc-product-image", "Invented notebook"),
    ],
    [
      "extra text in the collapsed panel",
      bill.replace(
        'aria-expanded="false" style="display:none"></div>',
        'aria-expanded="false" style="display:none">Invented notebook</div>',
      ),
    ],
    [
      "unverified transaction ingress",
      bill.replace("HFC_ORDER_HISTORY", "SYNTHETIC_OTHER"),
    ],
    [
      "mixed picture metadata",
      bill.replace("display: none;", "display: none; background: red;"),
    ],
    [
      "unexplained non-rendered script text",
      bill.replace(
        "(function (placeholder) {",
        "(function (placeholder) { /* Invented merchandise */",
      ),
    ],
  ])(
    "rejects unsupported evidence in the verified presentation (%s)",
    async (_name, html) => {
      renderList = () => html + end;
      await expect(strict()).rejects.toMatchObject({
        reason: "LIST_CREDIT_CARD_BILL_UNVERIFIED",
      });
    },
  );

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
