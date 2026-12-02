import { existsSync } from "fs";
import { Browser, BrowserContext, chromium } from "playwright";
import type { Item } from "../../src/core/types/item";
import { ResilientExportError } from "../../src/poc/resilient-proof";
import { verifyResilientRetailItems } from "../../src/poc/resilient-retail";
import {
  getResilientRetailDiagnostic,
  type RetailDomReason,
} from "../../src/poc/resilient-retail-diagnostics";

const executablePath = [chromium.executablePath(), "/usr/bin/chromium"].find(
  existsSync,
);
const testBrowser = executablePath ? describe : describe.skip;
const title =
  '<div data-component="itemTitle"><a href="https://www.amazon.in/dp/B000000001">Invented item</a></div>';
const price = '<div data-component="unitPrice">₹9.25</div>';
const offscreen = '<span class="a-offscreen">₹9.25</span>';
const visual = '<span aria-hidden="true">₹9.25</span>';
const pricePair = (content = offscreen + visual): string =>
  '<div data-component="unitPrice"><span class="a-price a-text-price">' +
  content + '</span></div>';
const amazonPriceStyles = '<style>.a-offscreen { position:absolute; opacity:0 }</style>';
const qty = (text: string, attrs = ""): string =>
  `<span data-component="quantity" ${attrs}>${text}</span>`;
const container = (body: string, attrs = ""): string =>
  `<div data-component="purchasedItems" ${attrs}>${body}</div>`;
const row = (body: string): string =>
  `<div class="a-fixed-left-grid">${body}</div>`;
const money = {
  amount: 9.25,
  currency: "INR",
  currencySymbol: "₹",
  formatted: "INR 9.25",
};
const item: Item = {
  id: "B000000001",
  asin: "B000000001",
  name: "Invented item",
  quantity: 1,
  unitPrice: money,
  totalPrice: money,
  url: "https://www.amazon.in/dp/B000000001",
  orderHeader: {
    id: "111-0000000-0000001",
    orderId: "111-0000000-0000001",
    date: null,
    total: money,
    detailUrl: "",
    platform: "amazon",
    region: "IN",
  },
  platformData: {},
};

testBrowser("resilient retail proof in offline Chromium", () => {
  let browser: Browser;
  let context: BrowserContext;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath, headless: true });
    context = await browser.newContext({
      offline: true,
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) => route.abort());
  });
  afterAll(async () => {
    await browser?.close();
  });

  async function verify(html: string, items: Item[] = [item]): Promise<void> {
    const page = await context.newPage();
    try {
      await page.setContent(html);
      await verifyResilientRetailItems(page, items);
    } finally {
      await page.close();
    }
  }

  const globalCases: [RetailDomReason, string, number?][] = [
    ["RETAIL_CONTAINERS_MISSING", title + price, 0],
    ["RETAIL_CONTAINER_LIMIT", container("Visible").repeat(101)],
    [
      "RETAIL_CONTAINER_NOT_CURRENT",
      container(title + price, 'style="opacity:0"'),
      1,
    ],
    ["RETAIL_CONTAINER_NESTED", container(container(title + price)), 2],
    ["RETAIL_ROW_SCOPES_OVERLAP", container(row(row(title + price))), 1],
    ["RETAIL_FIELDS_UNOWNED", container(row(title + price) + qty("2")), 1],
    ["RETAIL_ROW_LIMIT", container(row(title + price).repeat(101))],
  ];
  test.each(globalCases)(
    "%s identifies the browser-wide rejection",
    async (reason, html, containerCount = undefined) => {
      // These predicates precede the empty extractor result even when both fail.
      const error: unknown = await verify(html, []).catch(
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(ResilientExportError);
      if (!(error instanceof ResilientExportError))
        throw new Error("Expected export failure");
      expect(error.reason).toBe("SYSTEMIC_FAILURE");
      expect(getResilientRetailDiagnostic(error)).toEqual({
        stage: "retail-dom",
        reason,
        containerCount,
      });
    },
  );

  const rowCases: [RetailDomReason, string, number?][] = [
    ["RETAIL_TITLE_COUNT", price, 0],
    ["RETAIL_TITLE_COUNT", title + title + price, 2],
    [
      "RETAIL_TITLE_NOT_CURRENT",
      title.replace("<a ", '<a aria-hidden="true" '),
      undefined,
    ],
    [
      "RETAIL_TITLE_EMPTY",
      '<div data-component="itemTitle"><a href="/dp/B000000001" style="display:inline-block;width:1px;height:1px"> </a></div>',
    ],
    ["RETAIL_PRICE_COUNT", title, 0],
    ["RETAIL_PRICE_COUNT", title + price + price, 2],
    [
      "RETAIL_PRICE_NOT_CURRENT",
      title + price.replace("<div ", "<div hidden "),
    ],
    [
      "RETAIL_PRICE_STRUCK_DESCENDANT",
      title + price.replace("₹9.25", "<del>₹9.25</del>"),
    ],
    [
      "RETAIL_PRICE_EVIDENCE_MISSING",
      title + price.replace("₹9.25", "$9.25") + qty("0"),
    ],
    [
      "RETAIL_PRICE_EVIDENCE_MISSING",
      title +
        price.replace("₹9.25", "<span hidden>₹9.25</span> no current price"),
    ],
    ["RETAIL_QUANTITY_COUNT", title + price + qty("0") + qty("2", "hidden"), 2],
    ["RETAIL_QUANTITY_NOT_CURRENT", title + price + qty("0", "hidden")],
    ["RETAIL_QUANTITY_FORMAT", title + price + qty("Qty: 0")],
  ];
  test.each(rowCases)(
    "%s identifies the first failing row predicate",
    async (reason, fields, matchCount = undefined) => {
      const error: unknown = await verify(
        container(row(title + price) + row(fields)),
        [item, item],
      ).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(ResilientExportError);
      if (!(error instanceof ResilientExportError))
        throw new Error("Expected export failure");
      expect(error.reason).toBe("SYSTEMIC_FAILURE");
      expect(getResilientRetailDiagnostic(error)).toEqual({
        stage: "retail-dom",
        reason,
        rowIndex: 1,
        rowCount: 2,
        itemCount: 2,
        matchCount,
      });
    },
  );

  test("accepts the existing layout with omitted and explicit quantity and matching current INR spans", async () => {
    const positive = title + price.replace("₹9.25", "<span>INR 9.25</span>");
    await expect(
      verify(
        container(row(positive) + row(title + price + qty("Quantity: 2"))),
        [item, { ...item, quantity: 2 }],
      ),
    ).resolves.toBeUndefined();
    await expect(verify(container(title + price))).resolves.toBeUndefined();
    await expect(verify(container(title + pricePair("<span>₹9.25</span>")))).resolves.toBeUndefined();
    await expect(
      verify(container(title + pricePair("<span>₹</span><span>9</span><span>.25</span>"))),
    ).resolves.toBeUndefined();
  });

  test("accepts the reproduced pair with Chromium-computed opacity and a rendered ARIA-hidden leaf", async () => {
    await expect(
      verify(amazonPriceStyles + container(row(title + pricePair() + qty("2"))), [
        { ...item, quantity: 2 },
      ]),
    ).resolves.toBeUndefined();
    await expect(
      verify(amazonPriceStyles + container(title + pricePair(offscreen + visual.replace("₹9.25", "INR 9.25")))),
    ).resolves.toBeUndefined();
  });

  test.each([
    ["different amounts", visual.replace("9.25", "9.26"), "RETAIL_PRICE_MISMATCH"],
    ["non-INR visual leaf", visual.replace("₹", "$"), "RETAIL_PRICE_PAIR_STRUCTURE"],
    ["invalid grouping", visual.replace("9.25", "9,,.25"), "RETAIL_PRICE_MISMATCH"],
    ["duplicate visual leaf", visual + visual, "RETAIL_PRICE_PAIR_STRUCTURE"],
    ["unexpected amount or text", visual + " ₹42", "RETAIL_PRICE_PAIR_STRUCTURE"],
    ["different owner", "</span><span>" + visual, "RETAIL_PRICE_PAIR_STRUCTURE"],
    ["nested markup", visual.replace("₹9.25", "<span>₹9.25</span>"), "RETAIL_PRICE_PAIR_STRUCTURE"],
    ["display none", visual.replace("<span ", '<span style="display:none" '), "RETAIL_PRICE_PAIR_NOT_CURRENT"],
    ["zero opacity", visual.replace("<span ", '<span style="opacity:0" '), "RETAIL_PRICE_PAIR_NOT_CURRENT"],
    ["transparent text", visual.replace("<span ", '<span style="color:rgba(20,30,40,0)" '), "RETAIL_PRICE_PAIR_NOT_CURRENT"],
    ["hidden attribute", visual.replace("<span ", '<span hidden '), "RETAIL_PRICE_PAIR_NOT_CURRENT"],
    ["hidden by clipping", visual.replace("<span ", '<span style="display:inline-block;overflow:hidden;width:0" '), "RETAIL_PRICE_PAIR_NOT_CURRENT"],
    ["struck by CSS", visual.replace("<span ", '<span style="text-decoration:line-through" '), "RETAIL_PRICE_PAIR_NOT_CURRENT"],
    ["struck by markup", visual.replace("₹9.25", "<s>₹9.25</s>"), "RETAIL_PRICE_STRUCK_DESCENDANT"],
  ])("rejects an accessibility pair with %s", async (_name, leaf, reason) => {
    const error: unknown = await verify(amazonPriceStyles + container(title + pricePair(offscreen + leaf)))
      .catch((failure: unknown) => failure);
    expect(error).toMatchObject({ reason: "SYSTEMIC_FAILURE" });
    if (!(error instanceof ResilientExportError)) throw new Error("Expected export failure");
    expect(getResilientRetailDiagnostic(error)).toMatchObject({ reason });
  });

  test("corroborates the reader's explicit INR amount and the owned quantity", async () => {
    const html = amazonPriceStyles + container(title + pricePair() + qty("2"));
    const mismatch = async (sample: Item, reason: string): Promise<void> => {
      const error: unknown = await verify(html, [sample]).catch((failure: unknown) => failure);
      if (!(error instanceof ResilientExportError)) throw new Error("Expected export failure");
      expect(getResilientRetailDiagnostic(error)).toMatchObject({ reason });
    };
    await mismatch(item, "RETAIL_QUANTITY_MISMATCH");
    await mismatch({ ...item, quantity: 2, unitPrice: { ...money, amount: 9.26 } }, "RETAIL_PRICE_MISMATCH");
    await mismatch({ ...item, quantity: 2, unitPrice: { ...money, currency: "USD" } }, "RETAIL_PRICE_MISMATCH");
  });

  test("rejects duplicated complete prices when both accessibility markers are missing", async () => {
    const error: unknown = await verify(container(title + pricePair("<span>₹9.25</span><span>₹9.25</span>")))
      .catch((failure: unknown) => failure);
    if (!(error instanceof ResilientExportError)) throw new Error("Expected export failure");
    expect(getResilientRetailDiagnostic(error)).toMatchObject({ reason: "RETAIL_PRICE_PAIR_STRUCTURE" });
  });
});
