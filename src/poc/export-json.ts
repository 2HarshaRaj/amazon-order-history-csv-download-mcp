#!/usr/bin/env node

import { mkdir, rename, rm, writeFile } from "fs/promises";
import { randomUUID } from "crypto";
import { dirname, isAbsolute, relative, resolve, sep } from "path";
import {
  cleanupFailureReports,
  DiagnosticError,
  FailureDiagnostics,
  FailureReport,
  safeFailureMessage,
  writeFailureReport,
} from "./failure-diagnostics";
import type { FatalPhase } from "./fatal-evidence";

import {
  AuthenticationRequiredError,
  closeBrowser,
  closeResilientBrowser,
  extractOrderItems,
  extractResilientOrder,
  listOrders,
  listOrdersWithCoverage,
  parseInputDate,
} from "./hardened-index-v3";
import { validateNowUrl } from "./amazon-now";
import { NOW_LINE_TOTAL_ONLY } from "./now-line-total";
import { BATCH_ID, isBoundOutput, RESILIENT_KIND, RESILIENT_VERSION, resultCounts, type ResilientOutcome, type ResilientResult, validateResilientResult, validateVerifiedOrder, writeResilientResult } from "./resilient-contract";
import { currentAmazonDate, ResilientExportError, UnresolvedOrderError, type OrderLocalReason } from "./resilient-proof";

const MAX_ORDERS = 50;
const DEFAULT_MAX_ORDERS = 20;
const CURRENCY = "INR";

type SafeMoney = { amount: number; currency: string };
type ListedOrder = Awaited<ReturnType<typeof listOrders>>["orders"][number];
type ExtractedItems = Awaited<ReturnType<typeof extractOrderItems>>;

export interface CliOptions {
  startDate: string;
  endDate: string;
  maxOrders: number;
  output: string;
}

export interface JsonItem {
  lineIndex: number;
  asin: string;
  productName: string;
  quantity: number;
  unitPrice: number | null;
  itemTotal: number | null;
  currency: "INR";
  extractionSource: string;
}

export interface JsonOrder {
  orderId: string;
  orderDate: string;
  orderTotal: number | null;
  currency: "INR";
  status?: "cancelled";
  orderUrl: string;
  extractedAt: string;
  items: JsonItem[];
  adjustments: JsonAdjustment[];
}

export interface JsonAdjustment {
  adjustmentIndex: number;
  type:
    | "shipping"
    | "marketplace_fee"
    | "discount"
    | "promotion"
    | "tax"
    | "gift_wrap"
    | "other";
  label: string;
  amount: number;
  currency: "INR";
  extractionSource: "order-detail-summary" | "amazon-now-bill-summary";
}

export interface JsonExport {
  metadata: { windowStart: string; windowEnd: string; pagesScanned: number };
  orders: JsonOrder[];
}

interface ExportLifecycleDependencies {
  run: (options: CliOptions) => Promise<void>;
  close: () => Promise<void>;
}

interface ExportRunDependencies {
  list: typeof listOrders;
  extract: typeof extractOrderItems;
  write: typeof validateAndWriteExport;
  report?: (report: FailureReport) => Promise<void>;
  cleanup?: () => Promise<void>;
}

interface OutputPathOperations {
  isAbsolute(path: string): boolean;
  relative(from: string, to: string): string;
  resolve(path: string): string;
  sep: string;
}

const AUTH_REQUIRED_MESSAGE =
  "Amazon.in login required. Complete sign-in/OTP in the visible dedicated Chromium window, then rerun the command. The browser has been left open.";

/** Only fixed, locally authored option messages may reach stderr. */
class CliOptionsError extends Error {}

function optionValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith("--"))
    throw new CliOptionsError(`${name} requires a value.`);
  return value;
}

export function parseCliOptions(
  argv: string[],
  repositoryRoot = process.cwd(),
): CliOptions | ResilientCliOptions {
  const known = new Set([
    "--start-date",
    "--end-date",
    "--max-orders",
    "--output",
    "--mode",
    "--batch-id",
  ]);
  for (let index = 0; index < argv.length; index += 2) {
    if (!known.has(argv[index]))
      throw new CliOptionsError(
        "Unknown argument. Use --start-date, --end-date, --max-orders, --output, --mode, and --batch-id.",
      );
  }

  const startDate = optionValue(argv, "--start-date");
  const endDate = optionValue(argv, "--end-date");
  const outputArg = optionValue(argv, "--output");
  if (!startDate || !endDate)
    throw new CliOptionsError(
      "Both --start-date and --end-date are required (YYYY-MM-DD).",
    );
  if (!outputArg)
    throw new CliOptionsError(
      "--output is required and must point outside the repository.",
    );
  let startKey: number;
  let endKey: number;
  try {
    startKey = parseInputDate(startDate);
    endKey = parseInputDate(endDate);
  } catch {
    throw new CliOptionsError(
      "Dates must be valid calendar dates in YYYY-MM-DD format.",
    );
  }
  if (startKey > endKey)
    throw new CliOptionsError("--start-date must be on or before --end-date.");

  const maxText = optionValue(argv, "--max-orders");
  const maxOrders =
    maxText === undefined ? DEFAULT_MAX_ORDERS : Number(maxText);
  if (!Number.isInteger(maxOrders) || maxOrders < 1 || maxOrders > MAX_ORDERS) {
    throw new CliOptionsError(
      "--max-orders must be an integer from 1 through 50.",
    );
  }

  const output = validateOutputPath(outputArg, repositoryRoot);
  const flags = argv.filter((_value, index) => index % 2 === 0);
  const mode = optionValue(argv, "--mode");
  const batchId = optionValue(argv, "--batch-id");
  if (mode === "resilient") {
    if (new Set(flags).size !== flags.length || !batchId || !BATCH_ID.test(batchId) ||
        !isBoundOutput(output, batchId) || startDate.slice(0, 4) !== endDate.slice(0, 4) ||
        (maxText !== undefined && maxText !== String(maxOrders)))
      throw new CliOptionsError("Invalid resilient batch arguments. See the resilient contract in README.");
    return { startDate, endDate, maxOrders, output, mode, batchId };
  }
  if ((mode !== undefined && mode !== "strict") || batchId !== undefined ||
      flags.filter(flag => flag === "--mode").length > 1)
    throw new CliOptionsError("Invalid export mode or batch argument.");
  return { startDate, endDate, maxOrders, output };
}

export function validateOutputPath(
  outputArg: string,
  repositoryRoot: string,
  pathOperations: OutputPathOperations = {
    isAbsolute,
    relative,
    resolve,
    sep,
  },
): string {
  const output = pathOperations.resolve(outputArg);
  const root = pathOperations.resolve(repositoryRoot);
  const fromRoot = pathOperations.relative(root, output);
  if (
    !pathOperations.isAbsolute(outputArg) ||
    fromRoot === "" ||
    (fromRoot !== ".." &&
      !fromRoot.startsWith(`..${pathOperations.sep}`) &&
      !pathOperations.isAbsolute(fromRoot))
  ) {
    throw new CliOptionsError(
      "--output must be an absolute path outside the repository.",
    );
  }
  return output;
}

function numericMoney(
  value: SafeMoney | undefined,
  label: "order total" | "unit price" | "item total",
): number {
  if (
    !value ||
    value.currency !== CURRENCY ||
    !Number.isFinite(value.amount) ||
    value.amount < 0
  ) {
    throw new DiagnosticError(
      "validation",
      label === "order total"
        ? "ORDER_TOTAL_INVALID"
        : label === "unit price"
          ? "UNIT_PRICE_INVALID"
          : "ITEM_TOTAL_INVALID",
      `Export validation failed: ${label} must be a non-negative numeric INR amount.`,
    );
  }
  return value.amount;
}

function adjustmentMoney(value: SafeMoney | undefined): number {
  if (!value || value.currency !== CURRENCY || !Number.isFinite(value.amount)) {
    throw new DiagnosticError(
      "adjustments",
      "ADJUSTMENT_AMOUNT_INVALID",
      "Export validation failed: invalid order adjustment.",
    );
  }
  return value.amount;
}

export function createExportDocument(
  options: Pick<CliOptions, "startDate" | "endDate">,
  pagesScanned: number,
  orders: Array<{ summary: ListedOrder; detail: ExtractedItems }>,
  extractedAt: string,
  diagnostics?: FailureDiagnostics,
): JsonExport {
  diagnostics?.at("validation", "EXPORT_METADATA_INVALID");
  if (!Number.isInteger(pagesScanned) || pagesScanned < 0)
    throw new DiagnosticError(
      "validation",
      "EXPORT_METADATA_INVALID",
      "Export validation failed: invalid page count.",
    );
  if (Number.isNaN(Date.parse(extractedAt)))
    throw new DiagnosticError(
      "validation",
      "EXPORT_METADATA_INVALID",
      "Export validation failed: invalid extraction timestamp.",
    );

  const seenOrderIds = new Set<string>();
  const jsonOrders = orders.map((order, orderIndex): JsonOrder => {
    const { summary, detail } = order;
    diagnostics?.select(summary, orderIndex);
    diagnostics?.detail(detail);
    diagnostics?.at("validation", "ORDER_FACTS_INVALID");
    if (
      !summary.orderId ||
      seenOrderIds.has(summary.orderId) ||
      !summary.orderDate ||
      detail.orderId !== summary.orderId
    ) {
      throw new DiagnosticError(
        "validation",
        "ORDER_FACTS_INVALID",
        "Export validation failed: missing or mismatched required order facts.",
      );
    }
    seenOrderIds.add(summary.orderId);
    // Amazon publishes no monetary facts for this explicitly cancelled shape.
    // Nulls represent unavailable values without bypassing normal reconciliation.
    const cancelledWithoutMoney =
      summary.nowDetailUrl === undefined &&
      summary.status === "cancelled" &&
      summary.orderTotal === undefined &&
      detail.orderTotal === undefined &&
      detail.orderTotalSource === undefined &&
      detail.extractionSource === "cancelled-order-list" &&
      detail.adjustments.length === 0 &&
      detail.items.length > 0 &&
      detail.items.every(
        (item) => item.unitPrice === undefined && item.itemTotal === undefined,
      );
    const nowOrder = detail.orderTotalSource === "amazon-now-you-pay" &&
      detail.extractionSource === "amazon-now-order-details" && summary.nowDetailUrl !== undefined;
    if (!cancelledWithoutMoney && (summary.nowDetailUrl !== undefined
      ? !nowOrder : detail.orderTotalSource !== "order-detail-grand-total"))
      throw new DiagnosticError(
        "validation", "ORDER_TOTAL_INVALID",
        summary.nowDetailUrl !== undefined
          ? "Export validation failed: order total requires the Amazon Now You pay source."
          : "Export validation failed: order total requires the Order Details Grand Total source.",
      );
    const orderTotal = cancelledWithoutMoney
      ? null
      : numericMoney(detail.orderTotal, "order total");
    const items = detail.items.map((item, lineIndex): JsonItem => {
      diagnostics?.item(lineIndex);
      if (
        !item.productName ||
        !Number.isInteger(item.quantity) ||
        item.quantity < 1
      ) {
        throw new DiagnosticError(
          "validation",
          "ITEM_FACTS_INVALID",
          "Export validation failed: invalid required item facts.",
        );
      }
      const lineOnly = "extractionSource" in item && item.extractionSource === NOW_LINE_TOTAL_ONLY;
      if (lineOnly) {
        const proof = "verifiedLineTotal" in item ? item.verifiedLineTotal : undefined;
        if (!nowOrder || summary.status === "cancelled" || cancelledWithoutMoney || item.unitPrice !== undefined ||
            !Number.isSafeInteger(item.quantity) || item.quantity <= 1 || !proof || proof.orderId !== summary.orderId ||
            proof.asin !== item.asin || !/^[A-Z0-9]{10}$/.test(item.asin ?? "") ||
            proof.quantity !== item.quantity || !Number.isSafeInteger(proof.itemTotalPaise) || proof.itemTotalPaise < 0 ||
            !item.itemTotal || item.itemTotal.currency !== CURRENCY ||
            item.itemTotal.amount !== proof.itemTotalPaise / 100) {
          throw new DiagnosticError("validation","UNIT_PRICE_INVALID","Verified Amazon Now line-total-only provenance is invalid.");
        }
      }
      return {
        lineIndex,
        asin: item.asin ?? "",
        productName: item.productName,
        quantity: item.quantity,
        unitPrice: cancelledWithoutMoney || lineOnly
          ? null
          : numericMoney(item.unitPrice, "unit price"),
        itemTotal: cancelledWithoutMoney
          ? null
          : numericMoney(item.itemTotal, "item total"),
        currency: CURRENCY,
        extractionSource: lineOnly ? NOW_LINE_TOTAL_ONLY : detail.extractionSource,
      };
    });
    if (items.length === 0)
      throw new DiagnosticError(
        "items",
        "ITEMS_EMPTY",
        "Export validation failed: an order has no validated item lines.",
      );
    const adjustments = detail.adjustments.map(
      (adjustment, adjustmentIndex): JsonAdjustment => {
        diagnostics?.adjustment(adjustmentIndex);
        return {
          adjustmentIndex,
          type: adjustment.type,
          label: adjustment.label,
          amount: adjustmentMoney(adjustment.amount),
          currency: CURRENCY,
          extractionSource: adjustment.extractionSource,
        };
      },
    );
    if (!cancelledWithoutMoney) {
      const itemsPaise = items.reduce(
        (sum, item) => sum + Math.round((item.itemTotal as number) * 100),
        0,
      );
      const adjustmentsPaise = adjustments.reduce(
        (sum, adjustment) => sum + Math.round(adjustment.amount * 100),
        0,
      );
      const orderTotalPaise = Math.round((orderTotal as number) * 100);
      diagnostics?.reconcile(itemsPaise, adjustmentsPaise, orderTotalPaise);
      if (Math.abs(itemsPaise + adjustmentsPaise - orderTotalPaise) > 1) {
        throw new DiagnosticError(
          "reconciliation",
          "TOTAL_MISMATCH",
          "Export validation failed: an order does not reconcile within one paise.",
        );
      }
    }
    return {
      orderId: summary.orderId,
      orderDate: summary.orderDate,
      orderTotal,
      currency: CURRENCY,
      status: summary.status,
      orderUrl: nowOrder
        ? validateNowUrl(summary.nowDetailUrl as string, summary.orderId)
        : `https://www.amazon.in/gp/your-account/order-details?orderID=${encodeURIComponent(summary.orderId)}`,
      extractedAt,
      items,
      adjustments,
    };
  });
  return {
    metadata: {
      windowStart: options.startDate,
      windowEnd: options.endDate,
      pagesScanned,
    },
    orders: jsonOrders,
  };
}

export async function writeExportFile(
  output: string,
  document: JsonExport,
): Promise<void> {
  const serialized = `${JSON.stringify(document, null, 2)}\n`;
  await mkdir(dirname(output), { recursive: true });
  const temporary = `${output}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, serialized, { encoding: "utf8", flag: "wx" });
    await rename(temporary, output);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export async function validateAndWriteExport(
  output: string,
  options: Pick<CliOptions, "startDate" | "endDate">,
  pagesScanned: number,
  orders: Array<{ summary: ListedOrder; detail: ExtractedItems }>,
  extractedAt: string,
  diagnostics?: FailureDiagnostics,
): Promise<JsonExport> {
  // Build and validate the complete payload before creating a directory or file.
  const document = createExportDocument(
    options,
    pagesScanned,
    orders,
    extractedAt,
    diagnostics,
  );
  diagnostics?.at("output", "OUTPUT_WRITE_FAILED");
  await writeExportFile(output, document);
  return document;
}

export async function runExport(
  options: CliOptions,
  log: (message: string) => void = console.error,
  dependencies: ExportRunDependencies = {
    list: listOrders,
    extract: extractOrderItems,
    write: validateAndWriteExport,
  },
): Promise<void> {
  const diagnostics = new FailureDiagnostics();
  let phase: FatalPhase = "discovery";
  try {
    log("Starting bounded Amazon.in export in the visible Chromium window.");
    diagnostics.at("list", "LIST_NAVIGATION_FAILED");
    const listed = await dependencies.list(
      options.startDate,
      options.endDate,
      options.maxOrders,
      diagnostics,
    );
    diagnostics.listed(listed.orders, listed.pagesScanned);
    log(
      `Inspected ${listed.pagesScanned} order-list page(s); validating ${listed.orders.length} order(s).`,
    );
    const combined: Array<{ summary: ListedOrder; detail: ExtractedItems }> =
      [];
    phase = "order";
    for (const [orderIndex, summary] of listed.orders.entries()) {
      diagnostics.select(summary, orderIndex);
      diagnostics.at("detail", "DETAIL_NAVIGATION_FAILED");
      const detail = await dependencies.extract(
        summary.orderId,
        diagnostics.itemDiagnostics,
        summary,
        diagnostics,
      );
      diagnostics.detail(detail);
      combined.push({ summary, detail });
    }
    diagnostics.at("validation", "ORDER_FACTS_INVALID");
    phase = "contract";
    const document = await dependencies.write(
      options.output,
      options,
      listed.pagesScanned,
      combined,
      new Date().toISOString(),
      diagnostics,
    );
    log(
      `Export complete: wrote ${document.orders.length} order(s) to the requested local file.`,
    );
    // Retention also runs on success; failures here cannot change the export result.
    try {
      await (dependencies.cleanup ?? cleanupFailureReports)();
    } catch {
      /* Reporting must not fail a successful export. */
    }
  } catch (error) {
    let report: FailureReport | undefined;
    let saved = false;
    try {
      report = await diagnostics.fatalReport(error, phase, error instanceof AuthenticationRequiredError);
      await (dependencies.report ?? writeFailureReport)(report);
      saved = true;
    } catch {
      /* A report must never replace the original failure. */
    }
    if (report) log(safeFailureMessage(report));
    log(
      saved
        ? "Owner-local failure report saved."
        : "Owner-local failure report unavailable; check local permissions and storage (README).",
    );
    throw error;
  }
}

export async function runExportWithBrowserLifecycle(
  options: CliOptions,
  dependencies: ExportLifecycleDependencies = {
    run: runExport,
    close: closeBrowser,
  },
): Promise<void> {
  let leaveBrowserOpen = false;
  let exportFailed = false;
  try {
    await dependencies.run(options);
  } catch (error) {
    leaveBrowserOpen = error instanceof AuthenticationRequiredError;
    exportFailed = true;
    throw error;
  } finally {
    if (!leaveBrowserOpen) {
      if (exportFailed) {
        try {
          await dependencies.close();
        } catch {
          /* Preserve the original export failure. */
        }
      } else {
        await dependencies.close();
      }
    }
  }
}

export interface ResilientCliOptions extends CliOptions {
  mode: "resilient";
  batchId: string;
}

interface ResilientDependencies {
  discover: typeof listOrdersWithCoverage;
  extract: typeof extractResilientOrder;
  close: typeof closeBrowser;
  write: typeof writeResilientResult;
  reportFatal?: (report: FailureReport) => Promise<void>;
  reportPending?: (report: FailureReport) => Promise<void>;
}

const REPORT_UNAVAILABLE = "Owner-local failure report unavailable; check local permissions and storage (README).";

async function retainFatalReport(
  diagnostics: FailureDiagnostics,
  error: unknown,
  phase: FatalPhase,
  write: (report: FailureReport) => Promise<void>,
  log: (message: string) => void,
  authentication = false,
): Promise<void> {
  try {
    await write(await diagnostics.fatalReport(error, phase, authentication));
  } catch {
    // The consumer recognizes only lines beginning with AMAZON_RESILIENT_ as protocol markers.
    log(REPORT_UNAVAILABLE);
  }
}

/** No consumable file exists until discovery, every terminal outcome, contract
 * validation and browser shutdown have all succeeded. */
export async function runResilientExport(
  options: ResilientCliOptions,
  dependencies: ResilientDependencies = {
    discover: listOrdersWithCoverage, extract: extractResilientOrder,
    close: closeResilientBrowser, write: writeResilientResult,
    reportFatal: writeFailureReport, reportPending: writeFailureReport,
  },
  log: (message: string) => void = console.error,
): Promise<ResilientResult> {
  const trace = new FailureDiagnostics();
  let phase: FatalPhase = "discovery";
  const retainPending = async (reason: OrderLocalReason): Promise<void> => {
    if (!dependencies.reportPending) return;
    try {
      await dependencies.reportPending(trace.pendingReport(reason));
    } catch {
      log(REPORT_UNAVAILABLE);
    }
  };
  try {
    const discoveryDate = currentAmazonDate();
    const { orders, exclusions, coverage } = await dependencies.discover(
      options.startDate, options.endDate, options.maxOrders, trace, discoveryDate,
    );
    trace.listed(orders, coverage.pagesScanned);
    phase = "order";
    const selected = orders.map(({ orderId, orderDate }) => ({ orderId, orderDate }));
    const outcomes: ResilientOutcome[] = [];
    for (const [index, summary] of orders.entries()) {
      const identity = selected[index];
      trace.select(summary, index);
      trace.clearNavigation();
      trace.at("detail", "DETAIL_NAVIGATION_FAILED");
      let detail: ExtractedItems;
      try {
        detail = await dependencies.extract(summary, trace);
      } catch (error) {
        if (!(error instanceof UnresolvedOrderError)) throw error;
        outcomes.push({ ...identity, status: "unresolved", scope: "order", reason: error.reason });
        await retainPending(error.reason);
        continue;
      }
      let order: JsonOrder;
      try {
        order = createExportDocument(options, coverage.pagesScanned,
          [{ summary, detail }], new Date().toISOString(), trace).orders[0];
      } catch (error) {
        // This reason is local only from validation of a returned complete
        // detail. The same code from an extraction adapter is not authority.
        if (!(error instanceof DiagnosticError) || error.stage !== "reconciliation" ||
            error.reason !== "TOTAL_MISMATCH" || error.category !== "validation") throw error;
        outcomes.push({ ...identity, status: "unresolved", scope: "order", reason: "TOTAL_MISMATCH" });
        await retainPending("TOTAL_MISMATCH");
        continue;
      }
      trace.at("validation", "RESULT_INVALID");
      outcomes.push({ ...identity, status: "verified",
        order: validateVerifiedOrder(order) });
    }
    trace.listCandidate();
    trace.clearNavigation();
    phase = "contract";
    trace.at("validation", "RESULT_INVALID");
    const counts = resultCounts(outcomes, exclusions);
    const result = validateResilientResult({
      kind: RESILIENT_KIND, schemaVersion: RESILIENT_VERSION, batchId: options.batchId,
      disposition: counts.unresolved ? "partial" : "complete",
      window: { startDate: options.startDate, endDate: options.endDate },
      coverage, selected, exclusions, outcomes, counts,
    }, { ...options, discoveryDate });
    phase = "shutdown";
    trace.at("shutdown", "BROWSER_CLOSE_FAILED");
    await dependencies.close();
    phase = "output";
    trace.at("output", "OUTPUT_WRITE_FAILED");
    await dependencies.write(options.output, result);
    return result;
  } catch (error) {
    const authentication = error instanceof AuthenticationRequiredError ||
      error instanceof ResilientExportError && error.reason === "AUTHENTICATION_REQUIRED";
    if (dependencies.reportFatal)
      await retainFatalReport(trace, error, phase, dependencies.reportFatal, log, authentication);
    if (phase !== "shutdown" && phase !== "output" && !authentication) {
      try {
        await dependencies.close();
      } catch {
        /* Preserve the original failure during browser cleanup. */
      }
    }
    if (authentication) throw new ResilientExportError("AUTHENTICATION_REQUIRED");
    if (phase === "output") throw new ResilientExportError("OUTPUT_FAILED");
    if (error instanceof ResilientExportError) throw error;
    if (error instanceof DiagnosticError) {
      if (error.reason === "DETAIL_ORDER_MISMATCH")
        throw new ResilientExportError("ROUTE_UNSAFE");
      if (phase === "discovery" && error.stage === "list" && error.category === "validation")
        throw new ResilientExportError("DISCOVERY_UNPROVEN");
    }
    throw new ResilientExportError(phase === "contract" ? "RESULT_INVALID" : "SYSTEMIC_FAILURE");
  }
}

async function main(): Promise<void> {
  process.setSourceMapsEnabled(true);
  const args = process.argv.slice(2);
  let options: CliOptions | ResilientCliOptions;
  try {
    options = parseCliOptions(args);
  } catch (error) {
    const trace = new FailureDiagnostics();
    trace.at("validation", "ARGUMENT_INVALID");
    await retainFatalReport(trace, error, "arguments", writeFailureReport, console.error);
    if (args.includes("--mode") || args.includes("--batch-id")) {
      console.error("AMAZON_RESILIENT_FATAL ARGUMENT_INVALID");
      process.exitCode = 1;
      return;
    }
    console.error(
      error instanceof CliOptionsError
        ? error.message
        : "Could not read export options. Check the required options and local paths.",
    );
    process.exitCode = 1;
    return;
  }

  if ("mode" in options) {
    try {
      const result = await runResilientExport(options);
      console.error("AMAZON_RESILIENT_RESULT " + result.disposition +
        " verified=" + result.counts.verified + " unresolved=" + result.counts.unresolved +
        " excluded=" + result.counts.excluded);
      process.exitCode = result.disposition === "partial" ? 2 : 0;
    } catch (error) {
      const reason = error instanceof ResilientExportError ? error.reason : "SYSTEMIC_FAILURE";
      console.error("AMAZON_RESILIENT_FATAL " + reason);
      if (reason === "AUTHENTICATION_REQUIRED") console.error(AUTH_REQUIRED_MESSAGE);
      process.exitCode = 1;
    }
    return;
  }
  try {
    await runExportWithBrowserLifecycle(options);
  } catch (error) {
    console.error(
      error instanceof AuthenticationRequiredError
        ? AUTH_REQUIRED_MESSAGE
        : "Export failed without writing personal order data to the console. Close the browser if it remains open, then retry.",
    );
    process.exitCode = 1;
  }
}

if (require.main === module) void main().catch(async (error: unknown) => {
  process.exitCode = 1;
  const trace = new FailureDiagnostics();
  trace.at("validation", "RESULT_INVALID");
  await retainFatalReport(trace, error, "contract", writeFailureReport, console.error);
  if (process.argv.includes("--mode") || process.argv.includes("--batch-id"))
    console.error("AMAZON_RESILIENT_FATAL SYSTEMIC_FAILURE");
  else console.error("Amazon export failed. See owner-local failure reports (README).");
});
