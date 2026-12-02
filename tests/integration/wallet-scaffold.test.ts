import { makeTestDirectory } from "../helpers/temp-directory";
/** Offline synthetic wallet ownership and non-content accounting regressions. */
import { existsSync, readFileSync } from "fs";
import { readFile, rm, writeFile } from "fs/promises";
import { join } from "path";
import { Browser, BrowserContext, Page, chromium } from "playwright";
import { classifyWalletFundingCard } from "../../src/poc/wallet-card-classification";
import {
  closeBrowser,
  extractOrderItems,
  listOrders,
  parseCurrentOrderPage,
} from "../../src/poc/hardened-index-v3";
import { FailureDiagnostics } from "../../src/poc/failure-diagnostics";
import { runExport, validateAndWriteExport } from "../../src/poc/export-json";

const executable = [chromium.executablePath(), "/usr/bin/chromium"].find(
  existsSync,
);
const browserTests = executable ? describe : describe.skip;
const fixture = readFileSync(
  join(__dirname, "fixtures/order-card-wallet-scaffold.html"),
  "utf8",
);
const minimal = readFileSync(
  join(__dirname, "fixtures/order-card-wallet-confirmed.html"),
  "utf8",
);
const id = "111-2222222-4444444",
  purchaseId = "111-2222222-3333333";
const selector = '.js-order-card, .order-card, [class*="order-card"]';
const purchase = (value = purchaseId): string =>
  `<section class="order-card"><div class="order-header">Order placed 1 October 2026<div>Total ₹10.00</div><span>${value}</span></div><div data-component="purchasedItems"><a href="/dp/B000000015">Invented merchandise</a></div></section>`;
const options = {
  startDate: "2026-10-01",
  endDate: "2026-10-02",
  maxOrders: 2,
};
const variants: [string, string, string][] = [
  ["populated actions", "document.querySelector('ul').innerHTML='<li><button>Options</button></li>'", "funding-only"],
  ["expander moved", "document.querySelector('#funding-block').append(document.querySelector('#actions-column'))", "funding-only"],
  ["presentation markup", "document.querySelector('h3').outerHTML='<div><em>Amazon Pay Wallet</em></div>'", "funding-only"],
  ["hidden quantity", "document.querySelector('.order-card').insertAdjacentHTML('beforeend','<span hidden>Qty: 1</span>')", "unverified"],
  ["extra product", "document.querySelector('#actions-column').insertAdjacentHTML('beforeend', '<a href=/dp/B0FAKE0099>Other product</a>')", "unverified"],
  ["conflicting ID", "document.querySelector('#actions-column').dataset.orderId='111-2222222-9999999'", "unverified"],
  ["conflicting image", "document.querySelector('img').alt='B0FAKE0099'", "unverified"],
];

browserTests("wallet empty actions scaffold", () => {
  let browser: Browser,
    context: BrowserContext,
    page: Page,
    html: string,
    second: string;
  beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: executable,
      headless: true,
    });
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    html = fixture;
    second = purchase();
    context = await browser.newContext({
      offline: true,
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html; charset=utf-8",
        body:
          new URL(route.request().url()).searchParams.get("page") === "2"
            ? second
            : html,
      }),
    );
    page = await context.newPage();
    await page.goto("https://www.amazon.in/your-orders/orders");
  });
  afterEach(async () => {
    await closeBrowser();
    await context.close();
    jest.restoreAllMocks();
  });
  const classify = async (): Promise<string> => {
    const card = page.locator(selector).first();
    return classifyWalletFundingCard(
      card,
      await card.innerText(),
      id,
      selector,
      options.startDate,
    );
  };
  test("accepts catalogue proof with an empty actions scaffold", async () => {
    expect(await classify()).toBe("funding-only");
    expect(await parseCurrentOrderPage(page)).toEqual([]);
  });
  test("minimal proven cards still work and code alone does not require a scaffold", async () => {
    await page.setContent(minimal + "<div></div>");
    expect(await classify()).toBe("funding-only");
    await page.evaluate(() =>
      document
        .querySelector(".order-card")
        ?.insertAdjacentHTML(
          "beforeend",
          '<div><script type="application/json">{"invented":"₹5"}</script><style>.invented { color: black }</style></div>',
        ),
    );
    expect(await classify()).toBe("funding-only");
  });
  test.each(["₹2.50", "₹41.00"])(
    "funding proof does not depend on the amount %s",
    async (amount) => {
      await page.setContent(fixture.replace("₹17.00", amount));
      expect(await classify()).toBe("funding-only");
    },
  );
  test.each(variants)("classifies %s by its business evidence", async (_label, code, expected) => {
    await page.evaluate(code);
    expect(await classify()).toBe(expected);
  });
  test("a scaffold with a mixed item preserves the previous complete output", async () => {
    html = fixture.replace(
      'role="list"></ul>',
      'role="list"><li><a href="/dp/B0FAKE0099">Other product</a></li></ul>',
    );
    await page.setContent(html);
    expect((await parseCurrentOrderPage(page))[0].orderId).toBe(id);
    jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
    const directory = await makeTestDirectory("synthetic-wallet-scaffold-");
    const output = join(directory, "orders.json");
    await writeFile(output, "prior complete export");
    try {
      await expect(
        runExport({ ...options, output }, () => {}, {
          list: listOrders,
          extract: extractOrderItems,
          write: validateAndWriteExport,
          report: async () => {},
          cleanup: async () => {},
        }),
      ).rejects.toBeInstanceOf(Error);
      expect(await readFile(output, "utf8")).toBe("prior complete export");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  test("counts funding once across pages without consuming merchandise slots", async () => {
    html =
      fixture +
      '<ul class="a-pagination"><li class="a-last"><a href="?page=2">Next</a></li></ul>';
    second = fixture + purchase() + purchase("111-2222222-5555555");
    jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
    const trace = new FailureDiagnostics();
    const selected = await listOrders(
      options.startDate,
      options.endDate,
      2,
      trace,
    );
    expect(selected.pagesScanned).toBe(2);
    expect(selected.orders.map((o) => o.orderId)).toEqual([
      purchaseId,
      "111-2222222-5555555",
    ]);
    expect(
      trace
        .report(new Error())
        .events.filter((e) => e.reason === "LIST_WALLET_FUNDING_EXCLUDED"),
    ).toEqual([expect.objectContaining({ count: 1, orderIndex: undefined })]);
  });
  test("conflicting funding facts across pages remain fatal", async () => {
    html =
      fixture +
      '<ul class="a-pagination"><li class="a-last"><a href="?page=2">Next</a></li></ul>';
    second = fixture.replace("₹17.00", "₹18.00") + purchase();
    jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
    await expect(
      listOrders(
        options.startDate,
        options.endDate,
        2,
        new FailureDiagnostics(),
      ),
    ).rejects.toMatchObject({ reason: "LIST_DUPLICATE_CONFLICT" });
  });
});
