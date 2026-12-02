import type { Page } from "playwright";
import type { Item } from "../../../src/core/types/item";
import { ResilientExportError } from "../../../src/poc/resilient-proof";
import { verifyResilientRetailItems } from "../../../src/poc/resilient-retail";
import {
  getResilientRetailDiagnostic,
  type RetailComparisonReason,
} from "../../../src/poc/resilient-retail-diagnostics";

const row = {
  name: "Invented item",
  href: "/dp/B000000001",
  quantity: 1,
  values: ["₹9.25", "INR 9.25"],
};
const item = {
  name: row.name,
  asin: "B000000001",
  quantity: 1,
  unitPrice: { amount: 9.25, currency: "INR" },
} as Item;

function proofPage(proof: unknown): Page {
  return {
    evaluate: jest.fn().mockResolvedValue(proof),
    url: () => "https://www.amazon.in/gp/your-account/order-details",
  } as unknown as Page;
}

async function diagnostic(page: Page, items: Item[] = [item]) {
  const error: unknown = await verifyResilientRetailItems(page, items).catch(
    (failure: unknown) => failure,
  );
  if (!(error instanceof ResilientExportError))
    throw new Error("Expected export failure");
  expect(error.constructor).toBe(ResilientExportError);
  expect(error.reason).toBe("SYSTEMIC_FAILURE");
  expect(error.message).toBe("SYSTEMIC_FAILURE");
  return getResilientRetailDiagnostic(error);
}

test("missing browser proof precedes missing extracted items", async () => {
  await expect(diagnostic(proofPage(null), [])).resolves.toEqual({
    stage: "retail-comparison",
    reason: "RETAIL_PROOF_MISSING",
  });
});

test("empty and mismatched item counts precede rejected rows", async () => {
  const proof = proofPage([{ reason: "RETAIL_PRICE_COUNT" }, row]);
  await expect(diagnostic(proof, [])).resolves.toEqual({
    stage: "retail-comparison",
    reason: "RETAIL_ITEMS_EMPTY",
    itemCount: 0,
    rowCount: 2,
  });
  await expect(diagnostic(proof)).resolves.toEqual({
    stage: "retail-comparison",
    reason: "RETAIL_ITEM_COUNT_MISMATCH",
    itemCount: 1,
    rowCount: 2,
  });
});

test("the diagnostic omits an out-of-range extracted count", async () => {
  const result = await diagnostic(
    proofPage([row]),
    Array<Item>(101).fill(item),
  );
  expect(JSON.parse(JSON.stringify(result))).toEqual({
    stage: "retail-comparison",
    reason: "RETAIL_ITEM_COUNT_MISMATCH",
    rowCount: 1,
  });
});

const comparisons: [RetailComparisonReason, typeof row | null][] = [
  ["RETAIL_ROW_INVALID", null],
  [
    "RETAIL_PRODUCT_URL_UNSAFE",
    { ...row, href: "https://example.invalid/dp/B000000001" },
  ],
  ["RETAIL_PRODUCT_PATH_INVALID", { ...row, href: "/gp/aw/d/B000000001" }],
  ["RETAIL_ASIN_MISMATCH", { ...row, href: "/dp/B000000002" }],
  ["RETAIL_NAME_MISMATCH", { ...row, name: "Different invented product" }],
  ["RETAIL_QUANTITY_UNSAFE", { ...row, quantity: Number.MAX_SAFE_INTEGER + 1 }],
  ["RETAIL_QUANTITY_MISMATCH", { ...row, quantity: 2 }],
  ["RETAIL_PRICE_MISMATCH", { ...row, values: ["₹9.25", "INR 9.26"] }],
  ["RETAIL_PRICE_MISMATCH", { ...row, values: ["₹,,,"] }],
];
test.each(comparisons)(
  "%s reports the failed comparison and zero-based row",
  async (reason, invalid) => {
    await expect(
      diagnostic(proofPage([row, invalid]), [item, item]),
    ).resolves.toEqual({
      stage: "retail-comparison",
      reason,
      rowIndex: 1,
      rowCount: 2,
      itemCount: 2,
    });
  },
);

test("an earlier comparison wins over a later DOM rejection and later comparisons", async () => {
  await expect(
    diagnostic(
      proofPage([
        { ...row, name: "Different", quantity: 2 },
        { reason: "RETAIL_TITLE_COUNT" },
      ]),
      [item, item],
    ),
  ).resolves.toMatchObject({ reason: "RETAIL_NAME_MISMATCH", rowIndex: 0 });
});

test("an unexpected browser error is passed through without fabricated evidence", async () => {
  const failure = new Error("Synthetic browser failure");
  const page = proofPage(null);
  jest.mocked(page.evaluate).mockRejectedValue(failure);
  await expect(verifyResilientRetailItems(page, [item])).rejects.toBe(failure);
});

test("an unexpected Node error is passed through without fabricated evidence", async () => {
  const failure = new Error("Synthetic comparison failure");
  const page = proofPage([row]);
  page.url = () => {
    throw failure;
  };
  await expect(verifyResilientRetailItems(page, [item])).rejects.toBe(failure);
});
