import type { Page } from "playwright";
import {
  parseRetailQuantity,
  readResilientRetailItems,
} from "../../../src/poc/resilient-retail";
import {
  MAX_RETAIL_ANCESTOR_DEPTH,
  resilientRetailDiagnosticSchema,
  retailRepresentation,
} from "../../../src/poc/resilient-retail-diagnostics";

test.each([
  "1",
  "Qty: 1",
  "Quantity: 1",
  "Qty 1",
  "Quantity: 1.0",
  "1 unit",
  " \u00a0Quantity = 1.000 units\u00a0 ",
])("reads %p as one explicitly evidenced unit", (value) => {
  expect(parseRetailQuantity(value)).toBe(1);
});

test("keeps scope diagnostics limited to fixed identifiers and bounded evidence", () => {
  const scope = {
    stage: "retail-scope",
    reason: "RETAIL_FIELDS_UNOWNED",
    ownership: {
      selector: "order-card-component",
      relation: "ancestor",
      depth: 3,
      component: "purchased-items",
      wrapperCount: 2,
      shipmentCount: 1,
      gridCount: 1,
      identityConflict: true,
    },
  };
  expect(resilientRetailDiagnosticSchema.safeParse(scope).success).toBe(true);
  for (const change of [
    { selector: "[data-private]" },
    { depth: MAX_RETAIL_ANCESTOR_DEPTH + 1 },
    { wrapperCount: 101 },
    { rawMarkup: "<div>Fictional</div>" },
  ]) {
    expect(
      resilientRetailDiagnosticSchema.safeParse({
        ...scope,
        ownership: { ...scope.ownership, ...change },
      }).success,
    ).toBe(false);
  }
});

test("rejects unsupported quantity evidence states and raw diagnostic data", () => {
  const field = {
    stage: "retail-field",
    reason: "RETAIL_QUANTITY_FORMAT",
    field: "quantity",
    expected: "positive-integer",
    asin: "B000000001",
    actual: [],
    quantityEvidence: { state: "present-unusable", rootCount: 2 },
  };
  expect(resilientRetailDiagnosticSchema.safeParse(field).success).toBe(true);
  for (const change of [
    { state: "unknown" },
    { rootCount: 101 },
    { inputValue: "Fictional" },
  ]) {
    expect(
      resilientRetailDiagnosticSchema.safeParse({
        ...field,
        quantityEvidence: { ...field.quantityEvidence, ...change },
      }).success,
    ).toBe(false);
  }
});

test("accepts the largest safe integer", () => {
  expect(parseRetailQuantity("9007199254740991.00 units")).toBe(
    Number.MAX_SAFE_INTEGER,
  );
});

test.each([
  "",
  "1.1",
  "1.00001",
  "0",
  "-1",
  "9007199254740992",
  "1–2",
  "1/2",
  "pack of 2",
  "2 x 1",
  "Qty: 1 Qty: 2",
  "1 bottle 200ml",
  "Quantity: 1e2",
  "Item 2",
  "Qty123",
])("rejects ambiguous or invalid quantity %p", (value) => {
  expect(parseRetailQuantity(value)).toBeUndefined();
});

test("propagates the original browser exception", async () => {
  const failure = new Error("Synthetic browser failure");
  const page = {
    evaluate: jest.fn().mockRejectedValue(failure),
  } as unknown as Page;
  await expect(readResilientRetailItems(page)).rejects.toBe(failure);
});

test.each([
  "Qty: https://example.invalid/?token=fictional",
  "Qty: person@example.invalid",
  "Qty: 999-555-0100",
  "Qty: 9995550100",
  "Qty: +91 999 555 0100",
  "Qty: 9999 0000 1111 2222",
  "Qty: card number 9999000011112222",
  "Qty: password=fictional",
  "Qty: 1 <span>secret</span>",
])("omits unsafe diagnostic representations", (value) => {
  expect(retailRepresentation(value, undefined)).toEqual({ omitted: true });
});

test("retains safe actual representations, parsed values and truncation", () => {
  expect(retailRepresentation("INR 9.26", 926)).toMatchObject({
    excerpt: "INR 9.26",
    value: 926,
  });
  const excerpt = retailRepresentation("Qty: " + "+".repeat(80), undefined);
  expect(excerpt).toMatchObject({ truncated: true });
  expect(excerpt.excerpt?.length).toBeLessThanOrEqual(64);
  expect(
    resilientRetailDiagnosticSchema.safeParse({
      stage: "retail-field",
      reason: "RETAIL_QUANTITY_FORMAT",
      rowIndex: 0,
      rowCount: 1,
      asin: "B000000001",
      field: "quantity",
      expected: "positive-integer",
      actual: [excerpt],
    }).success,
  ).toBe(true);
});
