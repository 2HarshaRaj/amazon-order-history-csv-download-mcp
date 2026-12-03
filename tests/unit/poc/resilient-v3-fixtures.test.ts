import { readFileSync } from "fs";
import { join } from "path";
import {
  type ResilientResult,
  validateResilientResult,
} from "../../../src/poc/resilient-contract";

function fixture(name: string): ResilientResult {
  return JSON.parse(
    readFileSync(
      join(__dirname, "..", "..", "fixtures", "resilient-v3", name + ".json"),
      "utf8",
    ),
  ) as ResilientResult;
}

function validate(result: ResilientResult): ResilientResult {
  return validateResilientResult(result, {
    ...result.window,
    batchId: result.batchId,
    discoveryDate: result.coverage.discoveryDate,
    maxOrders: result.coverage.orderLimit,
  });
}

test.each(["complete-empty", "complete-bill-only", "partial-mixed", "partial-retail-mixed"])(
  "accepts the synthetic v3 compatibility envelope %s",
  (name) => {
    const result = fixture(name);
    expect(validate(result)).toEqual(result);
  },
);

test.each(["reject-v2", "reject-v3-wrong-bill-count"])(
  "rejects the incompatible synthetic compatibility envelope %s",
  (name) => {
    expect(() => validate(fixture(name))).toThrow("RESULT_INVALID");
  },
);

test.each([
  [
    "missing zero count",
    "complete-empty",
    (v: ResilientResult) =>
      Reflect.deleteProperty(v.counts, "creditCardBillPayment"),
  ],
  [
    "negative bill count",
    "complete-bill-only",
    (v: ResilientResult) => {
      v.counts.creditCardBillPayment = -1;
    },
  ],
  [
    "fractional bill count",
    "complete-bill-only",
    (v: ResilientResult) => {
      v.counts.creditCardBillPayment = 1.5;
    },
  ],
  [
    "wrong reason counted as a bill",
    "complete-bill-only",
    (v: ResilientResult) => {
      v.exclusions[0].reason = "WALLET_FUNDING";
    },
  ],
  [
    "unknown reason",
    "complete-bill-only",
    (v: ResilientResult) =>
      Reflect.set(v.exclusions[0], "reason", "CREDIT_CARD_PAYMENT"),
  ],
  [
    "wrong bill date",
    "complete-bill-only",
    (v: ResilientResult) => {
      v.exclusions[0].orderDate = "2026-09-04";
    },
  ],
  [
    "unsupported bill identity shape",
    "complete-bill-only",
    (v: ResilientResult) => {
      v.exclusions[0].orderId = "01234567-89ab-4cde-8f01-234567890abc";
    },
  ],
  [
    "same identity selected and excluded",
    "partial-mixed",
    (v: ResilientResult) => {
      v.exclusions[0].orderId = v.selected[0].orderId;
    },
  ],
  [
    "outside-window accounting mismatch",
    "partial-mixed",
    (v: ResilientResult) => {
      v.coverage.outsideWindowCount = 0;
    },
  ],
  [
    "monetary facts on a retail unresolved outcome",
    "partial-retail-mixed",
    (v: ResilientResult) => Reflect.set(v.outcomes[1], "orderTotal", 10),
  ],
  [
    "bill count aliased to another key",
    "complete-bill-only",
    (v: ResilientResult) => {
      Reflect.deleteProperty(v.counts, "creditCardBillPayment");
      Reflect.set(v.counts, "creditCardBill", 1);
    },
  ],
] as const)("rejects %s", (_case, name, mutate) => {
  const result = fixture(name);
  mutate(result);
  expect(() => validate(result)).toThrow("RESULT_INVALID");
});
