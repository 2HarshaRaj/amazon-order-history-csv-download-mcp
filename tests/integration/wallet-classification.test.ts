import { makeTestDirectory } from "../helpers/temp-directory";
/** Owner-confirmed generic structure, entirely invented data, offline Chromium. */
import { existsSync, readFileSync } from "fs";
import { readFile, readdir, rm, writeFile } from "fs/promises";
import { join } from "path";
import { Browser, BrowserContext, Page, chromium } from "playwright";
import { classifyWalletFundingCard } from "../../src/poc/wallet-card-classification";
import {
  FailureDiagnostics,
  writeFailureReport,
} from "../../src/poc/failure-diagnostics";
import {
  closeBrowser,
  extractOrderItems,
  listOrders,
  parseCurrentOrderPage,
} from "../../src/poc/hardened-index-v3";
import { runExport, validateAndWriteExport } from "../../src/poc/export-json";

const executable = [chromium.executablePath(), "/usr/bin/chromium"].find(
  existsSync,
);
const browserTests = executable ? describe : describe.skip;
const walletId = "111-2222222-4444444",
  purchaseId = "111-2222222-3333333",
  otherId = "111-2222222-5555555";
const selector = '.js-order-card, .order-card, [class*="order-card"]';
const wallet = readFileSync(
  join(__dirname, "fixtures/order-card-wallet-confirmed.html"),
  "utf8",
);
const currentWallet = readFileSync(
  join(__dirname, "fixtures/order-card-wallet-current.html"),
  "utf8",
);
const failedWallet = readFileSync(join(__dirname, "fixtures/order-card-wallet-failed.html"), "utf8");
const detail = readFileSync(
  join(__dirname, "fixtures/order-detail-in-grand-total.html"),
  "utf8",
)
  .replaceAll("408-0000000-0000015", purchaseId)
  .replaceAll("1,220.00", "10.00")
  .replaceAll("1,225.00", "10.00")
  .replaceAll("₹5.00", "₹0.00")
  .replace(
    'id="od-subtotals"',
    `id="od-subtotals" data-order-id="${purchaseId}"`,
  );
const purchase = (id = purchaseId): string =>
  `<section class="order-card"><div class="order-header"><div>Order placed 1 October 2026</div><div>Total ₹10.00</div><span>${id}</span></div><div data-component="purchasedItems"><a href="/dp/B000000015">Invented merchandise</a></div><div>Paid using Amazon Pay wallet balance</div></section>`;
const next =
  '<ul class="a-pagination"><li class="a-last"><a href="?page=2">Next</a></li></ul>';
const options = {
  startDate: "2026-10-01",
  endDate: "2026-10-02",
  maxOrders: 2,
};
const uncertain: [string, string][] = [
  ["non-wallet catalogue", wallet.replaceAll("B01LTHND2O", "B0FAKE0099")],
  ["title lookalike", wallet.replace(">Amazon Pay Wallet<", ">Amazon Pay Wallet Plus<")],
  ["missing owned title", wallet.replace(/<h3>.*?<\/h3>/, "")],
  ["hidden title", wallet.replace("<h3>", "<h3 hidden>")],
  ["hidden title link", wallet.replace('"><h3>', '" hidden><h3>')],
  ["wrong card ownership", wallet.replace('"><h3>', '" class="order-card"><h3>')],
  ["hidden purchased items", wallet.replace('<div id="wallet-content">', '<div data-component="purchasedItems" hidden></div><div id="wallet-content">')],
  ["hidden quantity", wallet.replace("</h3>", "</h3><span hidden>Qty: 1</span>")],
  ["additional product", wallet.replace("</section>", '<a href="/dp/B0FAKE0099">Another product</a></section>')],
  ["conflicting catalogue", wallet.replace('B01LTHND2O"><h3>', 'B0FAKE0099"><h3>')],
  ["conflicting image identity", wallet.replace('alt="Invented wallet icon"', 'alt="B0FAKE0099"')],
  ["conflicting identity", wallet.replace('id="wallet-content"', 'id="wallet-content" data-order-id="111-2222222-9999999"')],
  ["duplicate identity", wallet.replace("</section>", "<span hidden>" + walletId + "</span></section>")],
  ["payment widget", wallet.replace('id="wallet-content"', 'data-component="paymentSummary"')],
];

browserTests("verified wallet funding classification", () => {
  let browser: Browser,
    context: BrowserContext,
    page: Page,
    html: string,
    second: string,
    requests: string[];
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
    html = wallet + purchase();
    second = purchase(otherId);
    requests = [];
    context = await browser.newContext({
      offline: true,
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      requests.push(url.pathname + url.search);
      let body = html;
      if (url.pathname.includes("order-details")) body = detail;
      else if (url.searchParams.get("page") === "2") body = second;
      return route.fulfill({ contentType: "text/html; charset=utf-8", body });
    });
    page = await context.newPage();
    await page.goto("https://www.amazon.in/your-orders/orders");
  });
  afterEach(async () => {
    await closeBrowser();
    await context.close();
    jest.restoreAllMocks();
  });
  const parse = async (fixture: string, trace?: FailureDiagnostics) => {
    await page.setContent(fixture);
    return parseCurrentOrderPage(page, trace);
  };
  test("exact confirmed structure excludes funding before the merchandise cap", async () => {
    const card = page.locator(selector).first();
    expect(
      await classifyWalletFundingCard(
        card,
        await card.innerText(),
        walletId,
        selector,
        options.startDate,
      ),
    ).toBe("funding-only");
    jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
    const trace = new FailureDiagnostics();
    const selected = await listOrders(
      options.startDate,
      options.endDate,
      1,
      trace,
    );
    expect(selected.orders.map((order) => order.orderId)).toEqual([purchaseId]);
    const events = trace
      .report(new Error())
      .events.filter(
        (event) => event.reason === "LIST_WALLET_FUNDING_EXCLUDED",
      );
    expect(events).toEqual([
      expect.objectContaining({ stage: "list", count: 1 }),
    ]);
    expect(events[0].orderIndex).toBeUndefined();
    expect(JSON.stringify(events)).not.toMatch(/111-|17\.00|Amazon Pay|\/dp\//);
  });

  test("the current owned shipment action and wallet route exclude the card", async () => {
    expect(await parse(currentWallet)).toEqual([]);
    expect(requests).toEqual(["/your-orders/orders"]);
  });

  test.each([
    ["successful", currentWallet, "/%64p/B01LTHND2%4F"],
    ["failed", failedWallet, "/gp%2Fproduct%2Fb01lthnd2o"],
  ])("excludes %s wallet cards with encoded catalogue links", async (_label, fixture, path) => {
    expect(await parse(fixture.replaceAll("/dp/B01LTHND2O", path))).toEqual([]);
    expect(requests).toEqual(["/your-orders/orders"]);
  });

  test.each([
    "/%64p/B0FAKE0099",
    "/gp%2Fproduct%2FB0FAKE0099",
    "/gp/aw/%64/B0FAKE0099",
  ])("retains mixed merchandise with an encoded catalogue link %s", async (path) => {
    const mixed = failedWallet
      .replace("</header>", "<div>Total ₹17.00</div></header>")
      .replace("</article>", `<a href="${path}">Invented product</a></article>`);
    expect((await parse(mixed)).map(order => order.orderId)).toEqual([walletId]);
  });

  test.each(["Payment failed", "Payment pending", "Cancelled", "Refunded"])(
    "excludes a verified %s wallet card before detail requests",
    async (status) => {
      html = failedWallet.replace("Payment failed", status) + purchase();
      jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
      await expect(listOrders(options.startDate, options.endDate, 1)).resolves.toMatchObject({
        orders: [{ orderId: purchaseId }],
      });
      expect(requests.every(url => !url.includes(walletId))).toBe(true);
    },
  );

  test.each([
    ["missing ID", walletId + "</span>", "</span>"],
    ["hidden date", "<span>1 October 2026</span>", "<span hidden>1 October 2026</span>"],
    ["duplicate date declaration", "<span>Order placed</span>", "<span>Order placed</span><span hidden>Order placed</span>"],
    ["conflicting action identity", "/spr/returns/cart?orderId=" + walletId, "/spr/returns/cart?orderId=" + otherId],
    ["duplicate details identity", "useCase=wallet_add_money", "useCase=wallet_add_money&amp;orderId=" + walletId],
    ["conflicting service", "wallet_add_money", "boson_flights"],
    ["conflicting transaction type alias", "useCase=wallet_add_money", "useCase=wallet_add_money&amp;Transaction_Type=boson_flights"],
    ["duplicate use-case alias", "useCase=wallet_add_money", "useCase=wallet_add_money&amp;use-case=wallet_add_money"],
    ["conflicting payment type alias", "useCase=wallet_add_money", "useCase=wallet_add_money&amp;payment%2Dtype=boson_flights"],
    ["conflicting generic type alias", "useCase=wallet_add_money", "useCase=wallet_add_money&amp;TYPE=boson_flights"],
    ["conflicting order number alias", "useCase=wallet_add_money", "useCase=wallet_add_money&amp;Order_Number=" + otherId],
    ["conflicting encoded order number on an action", "/spr/returns/cart?orderId=" + walletId, "/spr/returns/cart?orderId=" + walletId + "&amp;order%2Dnumber=" + otherId],
    ["encoded transaction route with a conflicting type", "/pay/transaction-details?", "/pay/%74ransaction-details?transaction_type=boson_flights&amp;"],
    ["foreign service", "/pay/transaction-details", "https://example.invalid/pay/transaction-details"],
    ["hidden service", 'href="/pay/transaction-details', 'hidden href="/pay/transaction-details'],
    ["duplicate product title", 'class="yohtmlc-product-title">', 'class="yohtmlc-product-title"><a hidden href="/dp/B01LTHND2O">Amazon Pay Wallet</a>'],
  ])("retains wallet-looking cards with %s", async (_name, before, after) => {
    const fixture = currentWallet.replace(before, after);
    expect(fixture).not.toBe(currentWallet);
    await page.setContent(fixture);
    const card = page.locator(selector).first();
    await expect(classifyWalletFundingCard(card, "Amazon Pay Wallet", walletId, selector, options.startDate))
      .resolves.toBe("unverified");
  });

  test("current wallet date must agree with the selected list date", async () => {
    await page.setContent(currentWallet);
    const card = page.locator(selector).first();
    expect(
      await classifyWalletFundingCard(
        card,
        await card.innerText(),
        walletId,
        selector,
        options.endDate,
      ),
    ).toBe("unverified");
  });

  test("a conflicting current wallet route on a later page preserves prior JSON", async () => {
    html = currentWallet + next;
    second =
      currentWallet.replace(
        "wallet_add_money",
        "unsupported_wallet_operation",
      ) + purchase();
    jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
    const directory = await makeTestDirectory("wallet-current-atomic-");
    const output = join(directory, "orders.json");
    try {
      await writeFile(output, "prior complete export");
      await expect(
        runExport({ ...options, output }, () => {}, {
          list: listOrders,
          extract: extractOrderItems,
          write: validateAndWriteExport,
          report: async () => {},
          cleanup: async () => {},
        }),
      ).rejects.toMatchObject({
        stage: "list",
        reason: "LIST_DUPLICATE_CONFLICT",
      });
      expect(await readFile(output, "utf8")).toBe("prior complete export");
      expect(await readdir(directory)).toEqual(["orders.json"]);
      expect(requests.some((url) => url.includes(walletId))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("a status and exact title cannot authorize an unknown catalogue item", async () => {
    expect(await parse(wallet.replaceAll("B01LTHND2O", "B0FAKE0099"))).toHaveLength(1);
  });
  test.each(uncertain)(
    "uncertain %s remains selected and preserves atomic failure",
    async (_name, fixture) => {
      expect(fixture).not.toBe(wallet);
      html = fixture;
      // Retention is observable independently from whichever strict detail rule fails.
      const selected = await parse(fixture);
      expect(selected).toHaveLength(1);
      expect(selected[0].orderId).toBe(walletId);
      jest
        .spyOn(chromium, "launchPersistentContext")
        .mockResolvedValue(context);
      const directory = await makeTestDirectory("wallet-class-atomic-");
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
        ).rejects.toMatchObject({ category: "validation" });
        expect(await readFile(output, "utf8")).toBe("prior complete export");
        expect(await readdir(directory)).toEqual(["orders.json"]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    15000,
  );
  test.each([
    ["legacy", wallet],
    ["current", currentWallet],
    ["failed", failedWallet],
  ])(
    "%s funding-only pages advance pagination without losing merchandise indexes",
    async (_variant, funding) => {
      html = funding + next;
      second = funding + purchase() + purchase(otherId);
      jest
        .spyOn(chromium, "launchPersistentContext")
        .mockResolvedValue(context);
      const trace = new FailureDiagnostics();
      const result = await listOrders(
        options.startDate,
        options.endDate,
        2,
        trace,
      );
      expect(result.pagesScanned).toBe(2);
      expect(result.orders.map((order) => order.orderId)).toEqual([
        purchaseId,
        otherId,
      ]);
      const events = trace
        .report(new Error())
        .events.filter(
          (event) => event.reason === "LIST_WALLET_FUNDING_EXCLUDED",
        );
      expect(events).toHaveLength(1);
      expect(events[0].count).toBe(1);
    },
  );
  test("old funding-only pages cannot trigger the merchandise date cutoff", async () => {
    html = wallet.replace("1 October 2026", "30 September 2026") + next;
    second = purchase();
    jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
    const result = await listOrders(
      options.startDate,
      options.endDate,
      1,
      new FailureDiagnostics(),
    );
    expect(result.pagesScanned).toBe(2);
    expect(result.orders.map((order) => order.orderId)).toEqual([purchaseId]);
  });
  test("new over-cap funding-looking cards retain the existing non-validation behavior", async () => {
    html = purchase() + wallet.replace("Total ₹17.00", "Total unavailable");
    jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
    const result = await listOrders(
      options.startDate,
      options.endDate,
      1,
      new FailureDiagnostics(),
    );
    expect(result.orders.map((order) => order.orderId)).toEqual([purchaseId]);
  });
  test("only funding records produce an empty merchandise export and no detail requests", async () => {
    html = wallet;
    jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
    const result = await listOrders(
      options.startDate,
      options.endDate,
      2,
      new FailureDiagnostics(),
    );
    expect(result.orders).toEqual([]);
    expect(result.pagesScanned).toBe(1);
    expect(requests.some((url) => url.includes("order-details"))).toBe(false);
    const directory = await makeTestDirectory("wallet-only-export-");
    const output = join(directory, "orders.json");
    try {
      await runExport({ ...options, output }, () => {}, {
        list: listOrders,
        extract: extractOrderItems,
        write: validateAndWriteExport,
        report: async () => {},
        cleanup: async () => {},
      });
      expect(JSON.parse(await readFile(output, "utf8")).orders).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  test.each(["payment widget", "product title"])(
    "a genuine wallet-related purchase is retained: %s",
    async (mode) => {
      const payment = wallet
        .slice(
          wallet.indexOf('<div id="wallet-content">'),
          wallet.lastIndexOf("</section>"),
        )
        .replace('id="wallet-content"', 'data-component="paymentSummary"');
      html =
        mode === "payment widget"
          ? purchase().replace("</section>", `${payment}</section>`)
          : purchase().replace(
              "Invented merchandise",
              "<h3>Invented case for Amazon Pay Wallet</h3>",
            );
      jest
        .spyOn(chromium, "launchPersistentContext")
        .mockResolvedValue(context);
      expect(
        (
          await listOrders(
            options.startDate,
            options.endDate,
            1,
            new FailureDiagnostics(),
          )
        ).orders.map((order) => order.orderId),
      ).toEqual([purchaseId]);
      const directory = await makeTestDirectory("wallet-paid-export-");
      const output = join(directory, "orders.json");
      try {
        await runExport({ ...options, output }, () => {}, {
          list: listOrders,
          extract: extractOrderItems,
          write: validateAndWriteExport,
          report: async () => {},
          cleanup: async () => {},
        });
        expect(
          JSON.parse(await readFile(output, "utf8")).orders[0].orderId,
        ).toBe(purchaseId);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
  test("conflicting funding duplicate amounts fail closed", async () => {
    html = wallet + wallet.replace("₹17.00", "₹18.00");
    await expect(parseCurrentOrderPage(page)).resolves.toHaveLength(1);
    await page.setContent(html);
    await expect(
      parseCurrentOrderPage(page, new FailureDiagnostics()),
    ).rejects.toMatchObject({ reason: "LIST_DUPLICATE_CONFLICT" });
  });
  test.each([
    "funding then purchase",
    "purchase then funding",
    "funding date conflict",
  ])("classification dedup fails closed: %s", async (mode) => {
    html =
      (mode === "purchase then funding" ? purchase(walletId) : wallet) + next;
    second =
      mode === "funding then purchase"
        ? purchase(walletId)
        : mode === "funding date conflict"
          ? wallet.replace("1 October", "2 October")
          : wallet;
    jest.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
    await expect(
      listOrders(
        options.startDate,
        options.endDate,
        3,
        new FailureDiagnostics(),
      ),
    ).rejects.toMatchObject({ reason: "LIST_DUPLICATE_CONFLICT" });
  });
  test.each([
    ["legacy", wallet],
    ["current", currentWallet],
    ["failed", failedWallet],
  ])(
    "%s verified exclusion publishes purchases only, preserving original names and total source",
    async (_variant, funding) => {
      html = funding + purchase();
      jest
        .spyOn(chromium, "launchPersistentContext")
        .mockResolvedValue(context);
      const directory = await makeTestDirectory("wallet-class-export-");
      const output = join(directory, "orders.json");
      try {
        await runExport({ ...options, output }, () => {}, {
          list: listOrders,
          extract: extractOrderItems,
          write: validateAndWriteExport,
          report: async () => {},
          cleanup: async () => {},
        });
        const document = JSON.parse(await readFile(output, "utf8"));
        expect(document.orders).toHaveLength(1);
        expect(document.orders[0].orderId).toBe(purchaseId);
        expect(document.orders[0].items[0].lineIndex).toBe(0);
        expect(document.orders[0].orderTotal).toBe(10);
        expect(requests.some((url) => url.includes(walletId))).toBe(false);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
  test("excluded counts persist without funding identities or amounts", async () => {
    const trace = new FailureDiagnostics();
    await parse(wallet, trace);
    const directory = await makeTestDirectory("wallet-class-report-");
    try {
      await writeFailureReport(trace.report(new Error()), directory);
      const [file] = await readdir(directory);
      const data = await readFile(join(directory, file), "utf8");
      expect(data).not.toMatch(/111-|17\.00|Amazon Pay Wallet|\/dp\//);
      expect(JSON.parse(data).events[0]).toMatchObject({
        reason: "LIST_WALLET_FUNDING_EXCLUDED",
        count: 1,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
