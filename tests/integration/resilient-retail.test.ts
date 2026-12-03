import { existsSync } from "fs";
import { Browser, BrowserContext, chromium } from "playwright";
import { FailureDiagnostics } from "../../src/poc/failure-diagnostics";
import {
  readResilientRetailItems,
  RetailItemFactsError,
} from "../../src/poc/resilient-retail";
import { ResilientExportError } from "../../src/poc/resilient-proof";
import { getResilientRetailDiagnostic } from "../../src/poc/resilient-retail-diagnostics";

const executablePath = [chromium.executablePath(), "/usr/bin/chromium"].find(
  existsSync,
);
const testBrowser = executablePath ? describe : describe.skip;
const title = (asin = "B000000001"): string =>
  '<div data-component="itemTitle"><a href="/dp/' +
  asin +
  '">Invented item ' +
  asin +
  "</a></div>";
const unit = (content = "₹9.25", attrs = ""): string =>
  '<div data-component="unitPrice" ' + attrs + ">" + content + "</div>";
const line = (content: string): string =>
  '<div data-component="lineTotal">' + content + "</div>";
const qty = (content: string, attrs = ""): string =>
  '<span data-component="quantity" ' + attrs + ">" + content + "</span>";
const container = (body: string, attrs = ""): string =>
  '<div data-component="purchasedItems" ' + attrs + ">" + body + "</div>";
const row = (body: string): string =>
  '<div class="a-fixed-left-grid">' + body + "</div>";
const offscreen = '<div class="a-offscreen"><b>INR 9.25</b></div>';
const visual = '<strong aria-hidden="true"><i>₹</i><b>9.25</b></strong>';
const alternate = (body = visual + offscreen): string =>
  unit("<section><div>" + body + "</div></section>");
const largeText = "synthetic".repeat(2000);
const largeScript = "<script>/*" + largeText + "*/</script>";
const largeStyle = "<style>/*" + largeText + "*/</style>";
const inertPayload =
  '<script type="application/json">"' + largeText + '"</script>';

testBrowser("resilient retail reader in offline Chromium", () => {
  let browser: Browser;
  let context: BrowserContext;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath, headless: true });
    context = await browser.newContext({
      offline: true,
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) =>
      route.fulfill({ body: "", contentType: "text/html" }),
    );
  });
  afterAll(async () => {
    await browser?.close();
  });

  async function read(
    html: string,
    trace?: FailureDiagnostics,
    path = "/gp/your-account/order-details",
  ): ReturnType<typeof readResilientRetailItems> {
    const page = await context.newPage();
    try {
      await page.goto("https://www.amazon.in" + path);
      await page.setContent(html);
      return await readResilientRetailItems(page, trace);
    } finally {
      await page.close();
    }
  }

  test.each(["/your-orders/orders", "/gp/your-account/order-details"])(
    "the standalone reader has no shipment wrapper exception on %s",
    async (path) => {
      const html = '<section data-component="orderCard"><div data-component="shipments">' +
        '<div data-component="shipmentsLeftGrid">' +
        container(row(title() + unit())) + '</div></div></section>';
      const error = await read(html, undefined, path).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(ResilientExportError);
      expect(getResilientRetailDiagnostic(error as ResilientExportError)).toMatchObject({
        reason: "RETAIL_FIELDS_UNOWNED",
        ownership: {
          selector: "order-card-component", relation: "ancestor", depth: 3,
          component: "purchased-items", wrapperCount: 1, shipmentCount: 1, gridCount: 1,
          identityConflict: false,
        },
      });
    },
  );

  test("rejects a wrapper with a claimed but unverified Grand Total", async () => {
    const page = await context.newPage();
    const orderId = "111-0000000-0000001";
    try {
      await page.goto("https://www.amazon.in/gp/your-account/order-details?orderID=" + orderId);
      await page.setContent('<p>Order # ' + orderId + '</p><section data-component="orderCard">' +
        '<div data-component="shipments"><div data-component="shipmentsLeftGrid">' +
        container(row(title() + unit())) + '</div></div></section>');
      const documentTime = await page.evaluate(() => performance.timeOrigin);
      await expect(readResilientRetailItems(page, undefined, {
        orderId, documentTime, renderedIdentity: true,
        total: { amount: 9.25, currency: "INR", currencySymbol: "₹", formatted: "₹9.25" },
      })).rejects.toMatchObject({ reason: "SYSTEMIC_FAILURE" });
    } finally {
      await page.close();
    }
  });

  test("reports a forbidden self-match as depth zero", async () => {
    const trace = new FailureDiagnostics();
    const failure = await read(container(row(title() + unit()), 'role="dialog"'), trace)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ResilientExportError);
    expect((await trace.fatalReport(failure, "order")).retail).toMatchObject({
      ownership: { selector: "dialog", relation: "self", depth: 0, component: "purchased-items" },
    });
  });

  test.each(["1", "Qty: 1", "Quantity: 1", "Qty 1", "Quantity: 1.0", "1 unit"])(
    "emits the same facts for quantity %p",
    async (value) => {
      await expect(
        read(container(row(title() + qty(value) + unit()))),
      ).resolves.toEqual([
        {
          asin: "B000000001",
          productName: "Invented item B000000001",
          quantity: 1,
          unitPrice: { currency: "INR", amount: 9.25 },
          itemTotal: { currency: "INR", amount: 9.25 },
        },
      ]);
    },
  );

  test("omission, agreeing explicit fields, independent line totals and explicit zero preserve every row in order", async () => {
    const html =
      container(
        row(title() + unit()) +
          row(
            title() +
              qty("2 units") +
              '<b class="od-item-view-qty">Qty: 2.0</b>' +
              unit() +
              line("Line total: INR 18.50"),
          ) +
          row(title("B000000002") + unit("₹0.00")),
      ) + container(title() + unit("₹1.20"));
    const items = await read(html);
    expect(
      items.map((item) => [
        item.asin,
        item.quantity,
        item.unitPrice.amount,
        item.itemTotal.amount,
      ]),
    ).toEqual([
      ["B000000001", 1, 9.25, 9.25],
      ["B000000001", 2, 9.25, 18.5],
      ["B000000002", 1, 0, 0],
      ["B000000001", 1, 1.2, 1.2],
    ]);
  });

  test.each([
    [
      "unrelated script",
      "<aside>" + largeScript + "</aside>" + container(row(title() + unit())),
    ],
    [
      "unrelated stylesheet",
      "<aside>" + largeStyle + "</aside>" + container(row(title() + unit())),
    ],
    [
      "inert payload inside a field",
      container(row(title() + unit("₹9.25" + inertPayload))),
    ],
    [
      "many unrelated text nodes",
      "<aside>" +
        "note<!--separator-->".repeat(24001) +
        "</aside>" +
        container(title() + unit()),
    ],
  ])("verifies retail facts with %s", async (_name, html) => {
    await expect(read(html)).resolves.toMatchObject([
      {
        asin: "B000000001",
        quantity: 1,
        unitPrice: { amount: 9.25, currency: "INR" },
      },
    ]);
  });

  test.each([
    [
      "quantity",
      qty("1" + "0".repeat(16000)) + unit(),
      "RETAIL_QUANTITY_FORMAT",
    ],
    ["visible price", unit("₹1" + "0".repeat(16000)), "RETAIL_PRICE_FORMAT"],
    [
      "accessible price",
      unit("₹9.25", 'aria-label="INR ' + largeText + '"'),
      "RETAIL_PRICE_FORMAT",
    ],
  ])("bounds oversized owned %s evidence", async (_name, fields, reason) => {
    const trace = new FailureDiagnostics();
    await expect(
      read(container(title() + fields), trace),
    ).rejects.toBeInstanceOf(RetailItemFactsError);
    expect(
      trace.pendingReport("RETAIL_ITEM_FACTS_UNVERIFIED").retail,
    ).toMatchObject({
      reason,
      omitted: true,
    });
  });

  test.each([
    alternate(),
    alternate(offscreen + "<div>" + visual + "</div>"),
    "<style>.a-offscreen { position:absolute; opacity:0 }</style>" +
      alternate(),
    "<style>.a-offscreen { position:absolute; clip-path:inset(50%) }</style>" +
      alternate(),
    unit('<span aria-label="INR 9.25"><em>₹</em><b>9.25</b></span>'),
    unit('<p aria-hidden="true" style="opacity:0.7">₹9.25</p>'),
    unit("<span>₹</span><span>9</span><span>.25</span>"),
  ])("accepts current semantic price presentations %#", async (price) => {
    // Separate the stylesheet from the item scope for fixtures that declare CSS.
    const css = /^<style>.*?<\/style>/.exec(price)?.[0] ?? "";
    await expect(
      read(css + container(title() + price.slice(css.length))),
    ).resolves.toMatchObject([
      { unitPrice: { amount: 9.25, currency: "INR" } },
    ]);
  });

  test.each([
    ["empty quantity", qty("") + unit(), "RETAIL_QUANTITY_FORMAT"],
    [
      "separate quantity declarations inside one field",
      qty("1<br>0") + unit(),
      "RETAIL_QUANTITY_FORMAT",
    ],
    [
      "unrelated digits in separate blocks",
      qty("<b style='display:block'>1</b><b style='display:block'>0</b>") +
        unit(),
      "RETAIL_QUANTITY_FORMAT",
    ],
    [
      "empty second quantity declaration",
      qty("1") + qty("", 'aria-label=""') + unit(),
      "RETAIL_QUANTITY_FORMAT",
    ],
    [
      "unreadable quantity",
      qty("pack of 2") + unit(),
      "RETAIL_QUANTITY_FORMAT",
    ],
    [
      "contradictory quantities",
      qty("1") + qty("2") + unit(),
      "RETAIL_QUANTITY_CONFLICT",
    ],
    [
      "nested contradictory quantities",
      qty("1 <b class='od-item-view-qty'>2</b>") + unit(),
      "RETAIL_QUANTITY_CONFLICT",
    ],
    ["hidden quantity", qty("1", "hidden") + unit(), "RETAIL_QUANTITY_FORMAT"],
    ["unit price missing", line("₹9.25"), "RETAIL_PRICE_EVIDENCE_MISSING"],
    [
      "incorrect currency",
      alternate(visual + offscreen.replace("INR", "USD")),
      "RETAIL_PRICE_FORMAT",
    ],
    [
      "accessible disagreement",
      alternate(visual + offscreen.replace("9.25", "9.26")),
      "RETAIL_PRICE_CONFLICT",
    ],
    [
      "additional unmarked value",
      alternate(visual + " ₹0.00" + offscreen),
      "RETAIL_PRICE_FORMAT",
    ],
    [
      "duplicate unmarked complete prices",
      unit("<span>₹9.25</span><span>₹9.25</span>"),
      "RETAIL_PRICE_FORMAT",
    ],
    ["invalid grouping", unit("₹9,,.25"), "RETAIL_PRICE_FORMAT"],
    ["struck markup", unit("<s>₹9.25</s>"), "RETAIL_PRICE_EVIDENCE_MISSING"],
    [
      "hidden markup",
      unit("<span hidden>₹9.25</span>"),
      "RETAIL_PRICE_EVIDENCE_MISSING",
    ],
    [
      "hidden visual with accessible candidate",
      alternate(
        visual.replace("<strong ", '<strong style="display:none" ') + offscreen,
      ),
      "RETAIL_PRICE_FORMAT",
    ],
    [
      "struck CSS",
      alternate(
        visual.replace(
          "<strong ",
          '<strong style="text-decoration:line-through" ',
        ) + offscreen,
      ),
      "RETAIL_PRICE_FORMAT",
    ],
    [
      "transparent visual",
      alternate(
        visual.replace("<strong ", '<strong style="opacity:0" ') + offscreen,
      ),
      "RETAIL_PRICE_FORMAT",
    ],
    [
      "transparent text",
      alternate(
        visual.replace("<strong ", '<strong style="color:rgba(20,30,40,0)" ') +
          offscreen,
      ),
      "RETAIL_PRICE_FORMAT",
    ],
    [
      "clipped visual",
      alternate(
        visual.replace(
          "<strong ",
          '<strong style="display:inline-block;width:0;overflow:hidden" ',
        ) + offscreen,
      ),
      "RETAIL_PRICE_FORMAT",
    ],
    [
      "hidden accessible amount",
      alternate(visual + offscreen.replace("<div ", "<div hidden ")),
      "RETAIL_PRICE_FORMAT",
    ],
    ["declared wrong role", unit("Line total: ₹9.25"), "RETAIL_PRICE_FORMAT"],
    ["concealed overlapping roles", unit(line("₹9.25")), "RETAIL_PRICE_ROLE"],
    [
      "line total contradicts quantity",
      qty("2") + unit() + line("₹9.25"),
      "RETAIL_LINE_TOTAL_CONFLICT",
    ],
    [
      "unsafe exact line calculation",
      qty("9007199254740991") + unit(),
      "RETAIL_LINE_TOTAL_UNSAFE",
    ],
  ])(
    "rejects %s with owned actual and expected evidence",
    async (_name, fields, reason) => {
      const trace = new FailureDiagnostics();
      await expect(
        read(container(row(title() + unit()) + row(title() + fields)), trace),
      ).rejects.toBeInstanceOf(RetailItemFactsError);
      expect(
        trace.pendingReport("RETAIL_ITEM_FACTS_UNVERIFIED").retail,
      ).toMatchObject({
        stage: "retail-field",
        reason,
        rowIndex: 1,
        rowCount: 2,
        asin: "B000000001",
        expected: expect.any(String),
        actual: expect.any(Array),
      });
    },
  );

  test.each([
    ["missing containers", title() + unit(), "RETAIL_CONTAINERS_MISSING"],
    ["container bound", container("Visible").repeat(101), "RETAIL_SCOPE_LIMIT"],
    [
      "hidden containers",
      container(title() + unit(), 'style="opacity:0"'),
      "RETAIL_CONTAINER_NOT_CURRENT",
    ],
    [
      "nested containers",
      container(container(title() + unit())),
      "RETAIL_CONTAINER_NESTED",
    ],
    [
      "overlapping scopes",
      container(row(row(title() + unit()))),
      "RETAIL_ROW_SCOPES_OVERLAP",
    ],
    [
      "rows bound",
      container(row(title() + unit()).repeat(101)),
      "RETAIL_ROW_LIMIT",
    ],
    [
      "merchandise traversal bound",
      container(row(title() + unit() + "<span></span>".repeat(24001))),
      "RETAIL_SCOPE_LIMIT",
    ],
    [
      "oversized product title",
      container(
        title().replace("Invented item B000000001", largeText) + unit(),
      ),
      "RETAIL_SCOPE_LIMIT",
    ],
    [
      "unowned declaration alongside inert payloads",
      largeScript +
        container(row(title() + unit()) + inertPayload + qty("2", "hidden")),
      "RETAIL_FIELDS_UNOWNED",
    ],
    [
      "contradictory product alongside unrelated stylesheet",
      largeStyle +
        container(
          row(
            title() +
              unit() +
              '<a href="/dp/B000000002"><img alt="Invented illustration"></a>',
          ),
        ),
      "RETAIL_PRODUCT_IDENTITY_CONFLICT",
    ],
    [
      "outside container",
      container(row(title() + unit())) + title("B000000002"),
      "RETAIL_FIELDS_UNOWNED",
    ],
    [
      "unowned product between rows",
      container(
        row(title() + unit()) + '<a href="/dp/B000000002">Another item</a>',
      ),
      "RETAIL_FIELDS_UNOWNED",
    ],
    [
      "unowned zero amount between rows",
      container(row(title() + unit()) + "<span>₹0.00</span>"),
      "RETAIL_FIELDS_UNOWNED",
    ],
    [
      "unowned quantity",
      container(row(title() + unit()) + qty("2")),
      "RETAIL_FIELDS_UNOWNED",
    ],
    [
      "unrecognized quantity placement",
      container(row(title() + unit() + "<span>Quantity: 2</span>")),
      "RETAIL_FIELDS_UNOWNED",
    ],
    [
      "partially present zero-value row",
      container(row(title() + unit()) + row(unit("₹0.00"))),
      "RETAIL_TITLE_COUNT",
    ],
    [
      "ambiguous titles",
      container(row(title() + unit() + title("B000000002"))),
      "RETAIL_TITLE_COUNT",
    ],
    [
      "hidden title",
      container(title().replace("<a ", "<a hidden ") + unit()),
      "RETAIL_TITLE_NOT_CURRENT",
    ],
    [
      "empty title",
      container(title().replace("Invented item B000000001", "") + unit()),
      "RETAIL_TITLE_EMPTY",
    ],
    [
      "unsafe product URL",
      container(
        title().replace("/dp/", "https://fictional.invalid/dp/") + unit(),
      ),
      "RETAIL_PRODUCT_URL_UNSAFE",
    ],
    [
      "unsupported product path",
      container(title().replace("/dp/", "/gp/aw/d/") + unit()),
      "RETAIL_PRODUCT_PATH_INVALID",
    ],
    [
      "same-priced product misattribution",
      container(
        row(title() + unit()) +
          row(
            '<a href="/dp/B000000002"><img alt="Fictional image"></a>' +
              title() +
              unit(),
          ),
      ),
      "RETAIL_PRODUCT_IDENTITY_CONFLICT",
    ],
    [
      "structural error after local ambiguity",
      container(row(title() + qty("2-3") + unit()) + row(unit())),
      "RETAIL_TITLE_COUNT",
    ],
  ])("keeps %s fatal", async (_name, html, reason) => {
    const error = await read(html).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ResilientExportError);
    if (!(error instanceof ResilientExportError))
      throw new Error("Expected fatal proof failure");
    expect(getResilientRetailDiagnostic(error)).toMatchObject({
      stage: "retail-scope",
      reason,
    });
  });
});
