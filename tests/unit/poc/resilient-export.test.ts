import { readFile, readdir, rm, writeFile } from "fs/promises";
import fs from "node:fs";
import { join, resolve, sep } from "path";
import { makeTestDirectory } from "../../helpers/temp-directory";
import {
  parseCliOptions,
  runResilientExport,
  type JsonOrder,
  type ResilientCliOptions,
} from "../../../src/poc/export-json";
import { AuthenticationRequiredError } from "../../../src/poc/hardened-index-v3";
import { NOW_LINE_TOTAL_ONLY } from "../../../src/poc/now-line-total";
import {
  DiagnosticError,
  type FailureDiagnostics,
  type FailureReport,
  writeFailureReport,
} from "../../../src/poc/failure-diagnostics";
import {
  validateResilientResult,
  writeResilientResult,
} from "../../../src/poc/resilient-contract";
import {
  currentAmazonDate,
  discoveryFilterForWindow,
  ResilientExportError,
  UnresolvedOrderError,
} from "../../../src/poc/resilient-proof";
import { resilientRetailFailure } from "../../../src/poc/resilient-retail-diagnostics";
import { captureExceptions } from "../../../src/poc/fatal-evidence";

const batchId = "01234567-89ab-4cde-8f01-234567890abc";
const startDate = "2026-01-02",
  endDate = "2026-01-03";
const options: ResilientCliOptions = {
  mode: "resilient",
  batchId,
  startDate,
  endDate,
  maxOrders: 10,
  output: join(__dirname, "..", "amazon-resilient-results", batchId + ".json"),
};
const orderId = (n: number): string =>
  "111-0000000-" + String(n).padStart(7, "0");
const summaries = [1, 2, 3].map((n) => ({
  orderId: orderId(n),
  orderDate: startDate,
}));
const money = (amount: number) => ({
  amount,
  currency: "INR",
  formatted: "INR " + amount,
});
const detail = (id: string, total = 10) => ({
  orderId: id,
  orderTotal: money(total),
  orderTotalSource: "order-detail-grand-total" as const,
  extractionSource: "order-detail",
  itemCount: 1,
  adjustments: [],
  items: [
    {
      asin: "B000000001",
      productName: "Invented product",
      quantity: 1,
      unitPrice: money(10),
      itemTotal: money(10),
    },
  ],
});
type Dependencies = NonNullable<Parameters<typeof runResilientExport>[1]>;

function scenario(orders = summaries, outsideWindowCount = 0) {
  const observedCount = orders.length + outsideWindowCount;
  const discover = jest.fn<
    ReturnType<Dependencies["discover"]>,
    Parameters<Dependencies["discover"]>
  >();
  discover.mockImplementation(
    async (_start, _end, _max, _trace, discoveryDate) => ({
      orders,
      exclusions: [],
      coverage: {
        filter: "year-2026",
        discoveryDate: discoveryDate ?? currentAmazonDate(),
        termination: observedCount
          ? ("DISABLED_NEXT" as const)
          : ("EMPTY_YEAR" as const),
        pagesScanned: 1,
        pageLimit: 20 as const,
        orderLimit: options.maxOrders,
        pages: [{ page: 1, records: observedCount, cursor: null }],
        declaredCount: observedCount,
        observedCount,
        outsideWindowCount,
      },
    }),
  );
  const extract = jest.fn<
    ReturnType<Dependencies["extract"]>,
    Parameters<Dependencies["extract"]>
  >();
  extract.mockImplementation(async (summary) => detail(summary.orderId));
  const close = jest.fn(async () => {});
  const write = jest.fn<
    ReturnType<Dependencies["write"]>,
    Parameters<Dependencies["write"]>
  >();
  write.mockResolvedValue(undefined);
  return { discover, extract, close, write };
}

describe("resilient CLI arguments", () => {
  const output = join(
    __dirname,
    "..",
    "..",
    "amazon-resilient-results",
    batchId + ".json",
  );
  const common = [
    "--start-date",
    startDate,
    "--end-date",
    endDate,
    "--output",
    output,
  ];
  const optIn = ["--mode", "resilient", "--batch-id", batchId];
  const unrelatedRoot = join(__dirname, "unrelated");
  test("default remains strictly the original CLI shape", () => {
    expect(parseCliOptions(common, unrelatedRoot)).toEqual({
      startDate,
      endDate,
      maxOrders: 20,
      output,
    });
    expect(parseCliOptions([...common, ...optIn], unrelatedRoot)).toMatchObject(
      {
        mode: "resilient",
        batchId,
      },
    );
  });
  test.each([
    ["unknown mode", [...common, "--mode", "recovery"]],
    ["batch without opt-in", [...common, "--batch-id", batchId]],
    ["absent batch", [...common, "--mode", "resilient"]],
    ["duplicate flag", [...common, ...optIn, "--output", output]],
    [
      "mismatched file",
      [...common.slice(0, -1), output.replace(".json", ".txt"), ...optIn],
    ],
    [
      "cross year",
      [...common.slice(0, 3), "2027-01-01", ...common.slice(4), ...optIn],
    ],
    ["coerced limit", [...common, ...optIn, "--max-orders", "0xA"]],
    [
      "wrong directory",
      [
        ...common.slice(0, -1),
        output.replace("amazon-resilient-results", "elsewhere"),
        ...optIn,
      ],
    ],
  ])("rejects %s before browser startup", (_name, argv) => {
    expect(() => parseCliOptions(argv, unrelatedRoot)).toThrow();
  });
});

test("verified and unresolved outcomes bind every selected identity and reuse the run trace", async () => {
  const d = scenario();
  const traces: FailureDiagnostics[] = [];
  d.extract.mockImplementation(async (summary, trace) => {
    traces.push(trace);
    if (summary.orderId === orderId(2))
      throw new UnresolvedOrderError("HFC_VOUCHER_UNSUPPORTED");
    return detail(summary.orderId);
  });
  const result = await runResilientExport(options, d);
  expect(result).toMatchObject({
    schemaVersion: 3,
    kind: "amazon-in-resilient-export",
    batchId,
    disposition: "partial",
    selected: summaries,
    outcomes: [
      { ...summaries[0], status: "verified", order: { orderTotal: 10 } },
      {
        ...summaries[1],
        status: "unresolved",
        scope: "order",
        reason: "HFC_VOUCHER_UNSUPPORTED",
      },
      { ...summaries[2], status: "verified", order: { orderTotal: 10 } },
    ],
    counts: { selected: 3, verified: 2, unresolved: 1, excluded: 0, creditCardBillPayment: 0 },
  });
  expect(new Set(traces).size).toBe(1);
  expect(result).not.toHaveProperty("orders");
  expect(d.close.mock.invocationCallOrder[0]).toBeLessThan(
    d.write.mock.invocationCallOrder[0],
  );
});

test("all-unresolved is partial, while proven empty is complete", async () => {
  const d = scenario();
  d.extract.mockRejectedValue(
    new UnresolvedOrderError("NOW_CANCELLATION_UNSUPPORTED"),
  );
  await expect(runResilientExport(options, d)).resolves.toMatchObject({
    disposition: "partial",
    counts: { selected: 3, unresolved: 3, verified: 0 },
  });
  for (const outsideWindow of [0, 3]) {
    const empty = scenario([], outsideWindow);
    await expect(runResilientExport(options, empty)).resolves.toMatchObject({
      disposition: "complete",
      selected: [],
      outcomes: [],
      coverage: { outsideWindowCount: outsideWindow },
    });
    expect(empty.extract).not.toHaveBeenCalled();
  }
});

test("only positive reconciliation failures from validated order assembly are local", async () => {
  const d = scenario();
  d.extract.mockResolvedValueOnce(detail(orderId(1), 10.03));
  d.extract.mockResolvedValueOnce(detail(orderId(2), 10.01));
  const result = await runResilientExport(options, d);
  expect(result.outcomes[0]).toMatchObject({
    status: "unresolved",
    reason: "TOTAL_MISMATCH",
  });
  expect(result.outcomes[1]).toMatchObject({
    status: "verified",
    order: { orderTotal: 10.01 },
  });
  const forged = scenario();
  forged.extract.mockRejectedValue(
    new DiagnosticError("reconciliation", "TOTAL_MISMATCH", "discard this"),
  );
  await expect(runResilientExport(options, forged)).rejects.toMatchObject({
    reason: "SYSTEMIC_FAILURE",
  });
  expect(forged.write).not.toHaveBeenCalled();
});

test.each([
  [new AuthenticationRequiredError(), "AUTHENTICATION_REQUIRED", false],
  [
    new DiagnosticError("detail", "DETAIL_ORDER_MISMATCH", "discard this"),
    "ROUTE_UNSAFE",
    true,
  ],
  [new Error("opaque transport failure"), "SYSTEMIC_FAILURE", true],
  [new ResilientExportError("ROUTE_UNSAFE"), "ROUTE_UNSAFE", true],
] as const)(
  "a fatal failure after a verified order prevents publication (%#)",
  async (error, reason, closes) => {
    const d = scenario();
    const report = jest.fn(async () => {});
    d.extract
      .mockResolvedValueOnce(detail(orderId(1)))
      .mockRejectedValueOnce(error);
    await expect(runResilientExport(options, { ...d, reportFatal: report })).rejects.toMatchObject({
      reason,
    });
    expect(d.extract).toHaveBeenCalledTimes(2);
    expect(d.close).toHaveBeenCalledTimes(closes ? 1 : 0);
    expect(d.write).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);
  },
);

test("failed diagnostic reporting and cleanup preserve the original retail fatal", async () => {
  const d = scenario();
  const diagnostic = {
    stage: "retail-scope",
    reason: "RETAIL_PRODUCT_IDENTITY_CONFLICT",
    rowIndex: 0,
    rowCount: 1,
    expectedAsin: "B000000001",
    actualAsin: "B000000002",
  } as const;
  const fatal = resilientRetailFailure(diagnostic);
  const report = jest.fn().mockRejectedValue(new Error("Synthetic writer failure"));
  d.extract.mockRejectedValueOnce(fatal);
  d.close.mockRejectedValueOnce(new Error("Synthetic cleanup failure"));
  const log = jest.fn();
  await expect(runResilientExport(options, { ...d, reportFatal: report }, log)).rejects.toBe(fatal);
  expect(d.close).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ retail: diagnostic }));
  expect(log).toHaveBeenCalledWith(expect.stringContaining("Owner-local failure report unavailable"));
  expect(d.extract).toHaveBeenCalledTimes(1);
  expect(d.write).not.toHaveBeenCalled();
});

test.each([
  ["startup", "discovery", "BROWSER_OPEN_FAILED", "SYSTEMIC_FAILURE"],
  ["auth", "discovery", "AUTHENTICATION_REQUIRED", "AUTHENTICATION_REQUIRED"],
  ["list", "discovery", "LIST_FACTS_MISSING", "DISCOVERY_UNPROVEN"],
  ["detail", "order", "DETAIL_TOTAL_READ_FAILED", "SYSTEMIC_FAILURE"],
  ["reconciliation", "order", "TOTAL_MISMATCH", "SYSTEMIC_FAILURE"],
  ["contract", "contract", "RESULT_INVALID", "RESULT_INVALID"],
  ["shutdown", "shutdown", "BROWSER_CLOSE_FAILED", "SYSTEMIC_FAILURE"],
  ["output", "output", "OUTPUT_WRITE_FAILED", "OUTPUT_FAILED"],
] as const)("retains the first fatal %s evidence", async (failure, phase, checkpoint, reason) => {
  const d = scenario();
  const log = jest.fn();
  const reportFatal = jest.fn(async (_report: FailureReport) => {});
  const original = new Error("Invented original failure");
  if (failure === "startup" || failure === "auth" || failure === "list") {
    d.discover.mockImplementation(async (_start, _end, _max, trace) => {
      if (failure === "auth") {
        trace.at("browser", "AUTHENTICATION_REQUIRED");
        throw new AuthenticationRequiredError();
      }
      if (failure === "startup") {
        trace.at("browser", "BROWSER_OPEN_FAILED");
        throw original;
      }
      trace.at("list", "LIST_FACTS_MISSING");
      throw new DiagnosticError("list", "LIST_FACTS_MISSING", original.message, "validation", { cause: original });
    });
  }
  if (failure === "detail" || failure === "reconciliation") {
    d.extract.mockImplementation(async (_order, trace) => {
      if (failure === "reconciliation") {
        trace.reconcile(500, 50, 600);
        throw original;
      }
      trace.at("detail", "DETAIL_TOTAL_READ_FAILED");
      trace.grandTotal({ summaryCount: 0, expectedSummaryCount: 1, expectedCurrency: "INR" });
      throw new DiagnosticError("detail", "DETAIL_TOTAL_MISSING", original.message, "validation", { cause: original });
    });
  }
  if (failure === "contract") {
    const discover = d.discover.getMockImplementation();
    d.discover.mockImplementation(async (...args) => {
      const result = await discover?.(...args);
      if (!result) throw new Error("Synthetic coverage missing");
      return { ...result, coverage: { ...result.coverage, observedCount: 99 } };
    });
  }
  if (failure === "shutdown") d.close.mockRejectedValueOnce(original);
  if (failure === "output") d.write.mockRejectedValueOnce(original);

  await expect(runResilientExport(options, { ...d, reportFatal }, log)).rejects.toMatchObject({ reason });
  expect(reportFatal).toHaveBeenCalledTimes(1);
  const report = reportFatal.mock.calls[0][0];
  expect(report.fatal).toMatchObject({ phase, checkpoint });
  expect(report.fatal?.exceptions[0]).toMatchObject({
    name: expect.any(String), message: expect.any(String), stack: expect.stringContaining("at "),
    source: { file: expect.any(String), line: expect.any(Number), column: expect.any(Number) },
  });
  if (failure === "detail") {
    expect(report.failure.reason).toBe("DETAIL_TOTAL_MISSING");
    expect(report.order).toMatchObject(summaries[0]);
    expect(report.fatal?.detailTotal).toMatchObject({ summaryCount: 0, expectedSummaryCount: 1 });
  }
  if (failure === "reconciliation") {
    expect(report.reconciliation).toMatchObject({ actualPaise: 550, expectedPaise: 600 });
  }
  if (failure === "auth") expect(d.close).not.toHaveBeenCalled();
  else if (failure !== "shutdown" && failure !== "output")
    expect(reportFatal.mock.invocationCallOrder[0]).toBeLessThan(d.close.mock.invocationCallOrder[0]);
  if (failure !== "output") expect(d.write).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});

test("writes bounded exception and cause fields and redacts secrets before persistence", async () => {
  const d = scenario();
  const directory = await makeTestDirectory("fatal-evidence-");
  try {
    const secret = "invented-fixture-secret";
    const cause = new Error([
      "Browser operation failed while reading Grand Total",
      "URL https://www.amazon.in/your-orders/order-details?sessionToken=" + secret,
      "Authorization: Bearer " + secret,
      "Set-Cookie: session=" + secret,
      'password="' + secret + ' with spaces"',
      "OTP 123456",
      "Card number: 4111.1111.1111.1111",
      "Response body:",
      "this private arbitrary payload is omitted",
    ].join("\n"));
    const wrapper = new Error(("Synthetic explanation ".repeat(300)) + " password=" + secret, { cause });
    d.extract.mockRejectedValueOnce(wrapper);
    const log = jest.fn();
    await expect(runResilientExport(options, {
      ...d,
      reportFatal: report => writeFailureReport(report, directory),
    }, log)).rejects.toMatchObject({ reason: "SYSTEMIC_FAILURE" });
    const [file] = await readdir(directory);
    const saved = await readFile(join(directory, file), "utf8");
    const report = JSON.parse(saved) as FailureReport;
    expect(report.fatal?.exceptions).toHaveLength(2);
    expect(report.fatal?.exceptions[0].message).toMatch(/\[truncated\]$/);
    expect(report.fatal?.exceptions[1].message).toContain("Browser operation failed");
    expect(saved).not.toMatch(/invented-fixture-secret|private arbitrary payload|123456|4111\.1111/);
    expect(log).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a frame imitating a generated file cannot resolve a map outside the compiled tree", () => {
  const error = new Error("Synthetic failure");
  const generated = resolve(__dirname, "../../../dist");
  error.stack = "Error: Synthetic failure\n    at synthetic (" +
    generated + sep + ".." + sep + "outside.js:1:1)";
  const stat = jest.spyOn(fs, "lstatSync");
  try {
    expect(captureExceptions(error)[0].message).toBe("Synthetic failure");
    expect(stat.mock.calls.some(([file]) => String(file).endsWith("outside.js.map"))).toBe(false);
  } finally {
    stat.mockRestore();
  }
});

test("a failed browser close or owner-only write prevents a success disposition", async () => {
  const closing = scenario();
  closing.close.mockRejectedValueOnce(new Error("close failed"));
  await expect(runResilientExport(options, closing)).rejects.toMatchObject({
    reason: "SYSTEMIC_FAILURE",
  });
  expect(closing.write).not.toHaveBeenCalled();
  const writing = scenario();
  writing.write.mockRejectedValueOnce(new Error("private path detail"));
  await expect(runResilientExport(options, writing)).rejects.toMatchObject({
    reason: "OUTPUT_FAILED",
  });
});

test("validator refuses unknown versions, bad partitions, money and unallowlisted fields", async () => {
  const d = scenario();
  d.extract.mockRejectedValueOnce(
    new UnresolvedOrderError("HFC_VOUCHER_UNSUPPORTED"),
  );
  const valid = await runResilientExport(options, d);
  const expected = { ...options, discoveryDate: valid.coverage.discoveryDate };
  const mutations: Array<(value: any) => void> = [
    (v) => {
      v.schemaVersion = 1;
    },
    (v) => {
      v.kind = "legacy";
    },
    (v) => {
      v.disposition = "complete";
    },
    (v) => {
      v.window.startDate = "2026-01-01";
    },
    (v) => {
      v.selected[0].orderDate = "2026-02-30";
    },
    (v) => {
      v.coverage.pages[0].records = 2;
    },
    (v) => {
      v.coverage.pages[0].cursor = { kind: "page", value: 2 };
    },
    (v) => {
      v.coverage.declaredCount += 1;
    },
    (v) => {
      v.outcomes.pop();
    },
    (v) => {
      v.outcomes[0].reason = "arbitrary";
    },
    (v) => {
      v.outcomes[0].scope = "systemic";
    },
    (v) => {
      v.outcomes[0].rawError = "untrusted";
    },
    (v) => {
      v.outcomes[0].orderId = v.outcomes[1].orderId;
    },
    (v) => {
      v.outcomes[1].order.orderDate = "2026-01-03";
    },
    (v) => {
      v.outcomes[1].order.orderTotal = 11;
    },
    (v) => {
      v.outcomes[1].order.items[0].unitPrice = null;
    },
    (v) => {
      v.outcomes[1].order.items[0].productName = "Claim code: FICTIONAL";
    },
    (v) => {
      v.outcomes[1].order.orderUrl += "&token=synthetic";
    },
    (v) => {
      v.exclusions.push({ ...v.selected[0], reason: "WALLET_FUNDING" });
    },
    (v) => {
      v.counts.selected += 1;
    },
  ];
  for (const mutate of mutations) {
    const candidate = JSON.parse(JSON.stringify(valid));
    mutate(candidate);
    expect(() => validateResilientResult(candidate, expected)).toThrow(
      "RESULT_INVALID",
    );
  }
  expect(() =>
    validateResilientResult(valid, { ...expected, batchId: orderId(9) }),
  ).toThrow("RESULT_INVALID");
});

test("native v4 rejects oversized v2 item arrays before inspecting their entries", async () => {
  const valid = await runResilientExport(options, scenario([summaries[0]]));
  const [outcome] = valid.outcomes;
  if (outcome.status !== "verified") throw new Error("Invalid test fixture");

  const items = Array.from({ length: 101 }, () => outcome.order.items[0]);
  const inspectEntry = jest.fn(() => {
    throw new Error("Oversized collection entry was inspected");
  });
  Object.defineProperty(items, "0", { get: inspectEntry });
  const candidate = {
    ...valid,
    outcomes: [{ ...outcome, order: { ...outcome.order, items } }],
  };

  expect(() =>
    validateResilientResult(candidate, {
      ...options,
      discoveryDate: valid.coverage.discoveryDate,
    }),
  ).toThrow("RESULT_INVALID");
  expect(inspectEntry).not.toHaveBeenCalled();
});

test("v2 preserves both allowed null-money shapes and rejects malformed or extra nested fields", async () => {
  const valid = await runResilientExport(options, scenario([summaries[0]]));
  const [outcome] = valid.outcomes;
  if (outcome.status !== "verified") throw new Error("Invalid test fixture");
  const expected = { ...options, discoveryDate: valid.coverage.discoveryDate };
  const [line] = outcome.order.items;
  const cancelled: JsonOrder = {
    ...outcome.order,
    status: "cancelled",
    orderTotal: null,
    items: [
      {
        ...line,
        unitPrice: null,
        itemTotal: null,
        extractionSource: "cancelled-order-list",
      },
    ],
  };
  const lineTotalOnly: JsonOrder = {
    ...outcome.order,
    orderUrl:
      "https://www.amazon.in/uff/your-account/order-details?orderID=" +
      outcome.orderId,
    items: [
      {
        ...line,
        quantity: 2,
        unitPrice: null,
        extractionSource: NOW_LINE_TOTAL_ONLY,
      },
    ],
  };
  const withOrder = (order: unknown): unknown => ({
    ...valid,
    outcomes: [{ ...outcome, order }],
  });

  for (const order of [cancelled, lineTotalOnly]) {
    expect(validateResilientResult(withOrder(order), expected)).toEqual(
      withOrder(order),
    );
  }
  for (const order of [
    { ...cancelled, items: [{ ...cancelled.items[0], itemTotal: 0 }] },
    {
      ...lineTotalOnly,
      items: [{ ...lineTotalOnly.items[0], debug: "synthetic" }],
    },
    { ...lineTotalOnly, items: [{ ...lineTotalOnly.items[0], quantity: "2" }] },
    {
      ...lineTotalOnly,
      items: [
        { ...lineTotalOnly.items[0], quantity: Number.MAX_SAFE_INTEGER + 1 },
      ],
    },
    { ...lineTotalOnly, items: null },
    { ...lineTotalOnly, orderTotal: Infinity },
  ]) {
    expect(() => validateResilientResult(withOrder(order), expected)).toThrow(
      "RESULT_INVALID",
    );
  }
});

test("only the current inclusive 14-day same-year window selects last30 using India time", () => {
  const clock = jest
    .spyOn(Date, "now")
    .mockReturnValue(Date.parse("2026-09-19T18:30:00Z"));
  try {
    const today = currentAmazonDate();
    expect(today).toBe("2026-09-20");
    expect(discoveryFilterForWindow("2026-09-07", today, today)).toBe("last30");
    expect(discoveryFilterForWindow("2026-09-06", today, today)).toBe(
      "year-2026",
    );
    expect(discoveryFilterForWindow("2026-09-06", "2026-09-19", today)).toBe(
      "year-2026",
    );
    expect(discoveryFilterForWindow("2025-12-17", "2025-12-17", today)).toBe(
      "year-2025",
    );
    expect(
      discoveryFilterForWindow("2026-12-29", "2027-01-11", "2027-01-11"),
    ).toBe("year-2026");
  } finally {
    clock.mockRestore();
  }
});

test("validator binds recent coverage to the invocation date, filter, count and zero-based cursor", async () => {
  const d = scenario();
  const valid = await runResilientExport(options, d);
  const window = { startDate: options.startDate, endDate: "2026-01-15" };
  const expected = { ...options, ...window, discoveryDate: window.endDate };
  const recent = {
    ...valid,
    window,
    coverage: {
      ...valid.coverage,
      filter: "last30",
      discoveryDate: expected.discoveryDate,
      pagesScanned: 3,
      pages: [
        { page: 1, records: 1, cursor: null },
        { page: 2, records: 1, cursor: { kind: "page", value: 1 } },
        { page: 3, records: 1, cursor: { kind: "page", value: 2 } },
      ],
    },
  };
  expect(validateResilientResult(recent, expected)).toEqual(recent);
  const mutations = [
    { filter: "year-2026" },
    { discoveryDate: "2026-01-16" },
    { declaredCount: null },
    { declaredCount: 4 },
    { termination: "YEAR_COUNT" },
    {
      pages: recent.coverage.pages.map((page) =>
        page.cursor
          ? {
              ...page,
              cursor: { kind: "startIndex", value: 10 * (page.page - 1) },
            }
          : page,
      ),
    },
    {
      pages: recent.coverage.pages.map((page) =>
        page.cursor
          ? { ...page, cursor: { kind: "page", value: page.page } }
          : page,
      ),
    },
    {
      pages: recent.coverage.pages.map((page) =>
        page.cursor ? { ...page, cursor: { kind: "page", value: 1 } } : page,
      ),
    },
  ];
  for (const mutation of mutations) {
    expect(() =>
      validateResilientResult(
        { ...recent, coverage: { ...recent.coverage, ...mutation } },
        expected,
      ),
    ).toThrow("RESULT_INVALID");
  }
});

test("README example envelopes pass the same runtime validator", async () => {
  const readme = await readFile(
    join(__dirname, "..", "..", "..", "README.md"),
    "utf8",
  );
  const section =
    readme
      .split("#### Synthetic complete empty example")[1]
      ?.split("## Supported Regions")[0] ?? "";
  const examples = Array.from(
    section.matchAll(/```json\s*([\s\S]*?)```/g),
    (match) => JSON.parse(match[1]),
  );
  expect(examples).toHaveLength(2);
  for (const sample of examples) {
    expect(
      validateResilientResult(sample, {
        batchId: sample.batchId,
        ...sample.window,
        maxOrders: sample.coverage.orderLimit,
        discoveryDate: sample.coverage.discoveryDate,
      }),
    ).toEqual(sample);
  }
});

test("atomic owner-only output has no temporary files and a fatal rerun preserves the prior result", async () => {
  const root = await makeTestDirectory("resilient-output-");
  const dir = join(root, "amazon-resilient-results");
  const output = join(dir, batchId + ".json");
  try {
    const d = scenario();
    const result = await runResilientExport(
      { ...options, output },
      { ...d, write: writeResilientResult },
    );
    const original = await readFile(output, "utf8");
    expect(JSON.parse(original)).toEqual(result);
    expect(await readdir(dir)).toEqual([batchId + ".json"]);
    d.extract.mockRejectedValueOnce(new Error("fatal"));
    await expect(
      runResilientExport(
        { ...options, output },
        { ...d, write: writeResilientResult },
      ),
    ).rejects.toMatchObject({ reason: "SYSTEMIC_FAILURE" });
    expect(await readFile(output, "utf8")).toBe(original);
    expect(await readdir(dir)).toEqual([batchId + ".json"]);
    const gitPath = join(root, ".git");
    await writeFile(gitPath, "gitdir: synthetic");
    await expect(writeResilientResult(output, result)).rejects.toThrow();
    expect(await readFile(output, "utf8")).toBe(original);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
