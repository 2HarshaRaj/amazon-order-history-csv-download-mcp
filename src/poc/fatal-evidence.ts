import { z } from "zod/v4";
import { lstatSync, readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const MAX_MESSAGE = 2200;
const MAX_STACK = 4200;
const MAX_CAUSES = 4;
const OMITTED = "[redacted]";
const secretLabel =
  /\b(?:proxy[-_ ]?authorization|authorization|set[-_ ]?cookie|cookies?|passwords?|passwd|passphrases?|credentials?|(?:[\w-]+[-_])?tokens?|(?:access|refresh|auth|session|csrf|xsrf|api)[-_ ]?(?:token|key|id|secret)|otp(?:code)?|one[- ]time (?:password|code)|pin|cvv2?|cvc2?|security code|card[-_ ]?(?:number|expiry|expiration)|pan|upi(?: id| pin)?|payment (?:secret|token)|idempotencyId|orderDetails|x-amz-[\w-]+)\b(?:["']?\s*[:=]|\s+(?=["'\w]))|\bbearer\s+\S/i;

// Redact before bounding so a cutoff cannot leave a prefix of a secret behind.
export function sanitizeExceptionText(value: string, limit: number): string {
  let payload = false;
  const text = value
    .replace(
      new RegExp(String.fromCharCode(27) + "\\[[0-?]*[ -/]*[@-~]", "g"),
      "",
    )
    .replace(/[^\P{Cc}\n\r\t]/gu, "")
    .replace(/https?:\/\/[^\s<>"']+/gi, (match) => {
      const route = diagnosticRoute(match);
      return route.startsWith("/")
        ? "https://amazon.in" + route
        : "[URL omitted]";
    })
    .split(/\r?\n/)
    .map((line) => {
      if (/^\s*at\s/.test(line)) payload = false;
      if (
        /\b(?:request headers|response headers|response body|request body|raw html|raw dom)\s*[:=]/i.test(
          line,
        )
      ) {
        payload = true;
        return "[payload omitted]";
      }
      if (payload) return "";
      if (
        /<\/?[a-z][^>]*>/i.test(line) ||
        /data:[\w/+.-]+[;,]/i.test(line) ||
        /^\s*(?:\{|\[)\s*["{[]/.test(line)
      )
        return "[payload omitted]";
      return line
        .replace(secretLabel, " [secret field omitted] ")
        .replace(/\[secret field omitted\][^\r\n]*/g, "[secret field omitted]")
        .replace(/\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){1,2}\b/g, OMITTED)
        .replace(
          /\b(?:gh[pousr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|AKIA[A-Z0-9]{16}|sk-[A-Za-z0-9_-]+)\b/g,
          OMITTED,
        )
        .replace(/\b[\w_+/=-]{32,}\b/g, (match) =>
          /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(match) ||
          /^[A-Z]+(?:_[A-Z]+)+$/.test(match)
            ? match
            : OMITTED,
        )
        .replace(/(?<![\d-])(?:\d[ .-]?){12,18}\d(?![\d-])/g, OMITTED)
        .replace(/\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi, OMITTED);
    })
    .join("\n")
    .trim();
  return text.length > limit
    ? text.slice(0, limit - 14) + " …[truncated]"
    : text;
}

// Only fixed, understood routes cross the diagnostics boundary. Query strings,
// user information, dynamic path segments and fragments never cross it.
export function diagnosticRoute(value: string): string {
  if (value === "about:blank") return value;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      !["amazon.in", "www.amazon.in"].includes(url.hostname) ||
      url.port
    )
      return "outside-amazon";
    if (
      /^\/ap\/(?:signin|cvf|challenge|mfa)(?:\/|$)/i.test(url.pathname) ||
      /^\/errors\/validateCaptcha(?:\/|$)/i.test(url.pathname)
    )
      return "authentication";
    return [
      "/your-orders/orders",
      "/gp/css/order-history",
      "/gp/your-account/order-details",
      "/your-orders/order-details",
      "/gp/css/summary/print.html",
      "/uff/your-account/order-details",
      "/tez/browse/orderTracking",
      "/pay/transaction-details",
      "/pay/history",
    ].includes(url.pathname)
      ? url.pathname
      : "other-amazon-route";
  } catch {
    return "unavailable";
  }
}

const sanitized = (limit: number): z.ZodType<string> =>
  z
    .string()
    .max(limit)
    .transform((text) => sanitizeExceptionText(text, limit));

const sourceSchema = z.strictObject({
  function: sanitized(180).optional(),
  file: sanitized(500),
  line: z.int().positive(),
  column: z.int().positive(),
});
const exceptionSchema = z.strictObject({
  name: sanitized(100),
  message: sanitized(MAX_MESSAGE).optional(),
  stack: sanitized(MAX_STACK).optional(),
  source: sourceSchema.optional(),
  code: z
    .string()
    .regex(/^E[A-Z0-9_]{1,31}$/)
    .optional(),
  omissions: z.array(z.enum(["message", "stack", "source", "cause"])).max(4),
});
export const fatalPhaseSchema = z.enum([
  "arguments",
  "discovery",
  "order",
  "contract",
  "shutdown",
  "output",
]);
export type FatalPhase = z.infer<typeof fatalPhaseSchema>;

const routeSchema = z
  .string()
  .max(50)
  .refine(
    (route) =>
      [
        "about:blank",
        "outside-amazon",
        "authentication",
        "other-amazon-route",
        "unavailable",
      ].includes(route) ||
      (route.startsWith("/") &&
        diagnosticRoute("https://amazon.in" + route) === route),
  );
export const navigationSchema = z.strictObject({
  event: z.enum([
    "expected",
    "request",
    "response",
    "committed",
    "failed",
    "rejected",
    "crash",
  ]),
  route: routeSchema,
  status: z.int().min(100).max(599).optional(),
});
export type NavigationEvidence = z.infer<typeof navigationSchema>;

const domSchema = z.strictObject({
  route: routeSchema,
  orderCards: z.int().nonnegative().max(1000),
  grandTotalRegions: z.int().nonnegative().max(1000),
  grandTotalLabels: z.int().nonnegative().max(1000),
  purchasedItems: z.int().nonnegative().max(1000),
  authControls: z.int().nonnegative().max(1000),
  productNames: z.array(sanitized(300)).max(12),
  productNamesOmitted: z.int().nonnegative().max(1000),
});
export const fatalEvidenceSchema = z.strictObject({
  phase: fatalPhaseSchema,
  checkpoint: z.string().regex(/^[A-Z_]{1,64}$/),
  checkpointStage: z.string().regex(/^[a-z-]{1,24}$/),
  exceptions: z.array(exceptionSchema).min(1).max(MAX_CAUSES),
  navigation: z.array(navigationSchema).max(24),
  dom: domSchema.optional(),
  domUnavailable: z.boolean().optional(),
  producerReason: z
    .string()
    .regex(/^[A-Z_]{1,64}$/)
    .optional(),
  detailTotal: z
    .strictObject({
      expectedOrderId: z
        .string()
        .regex(
          /^(?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i,
        )
        .optional(),
      actualOrderId: z
        .string()
        .regex(
          /^(?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i,
        )
        .optional(),
      identityCount: z.int().nonnegative().optional(),
      summaryCount: z.int().nonnegative().optional(),
      candidateCount: z.int().nonnegative().optional(),
      expectedSummaryCount: z.literal(1).optional(),
      expectedCurrency: z.literal("INR").optional(),
      expectedTotalPaise: z.int().nonnegative().optional(),
      actualTotalsPaise: z.array(z.int()).max(10).optional(),
      absenceAllowed: z.boolean().optional(),
    })
    .optional(),
  comparison: z
    .strictObject({
      field: z.enum([
        "detail-order-id",
        "retail-asin",
        "retail-title",
        "retail-quantity",
        "retail-unit-price-paise",
      ]),
      expected: z.union([sanitized(300), z.int()]).optional(),
      actual: z
        .union([sanitized(300), z.int(), z.array(z.int().nullable()).max(12)])
        .optional(),
    })
    .optional(),
});
export type FatalEvidence = z.infer<typeof fatalEvidenceSchema>;

const projectRoot = resolve(__dirname, "../..");
const generatedRoot = resolve(projectRoot, "dist");

function originalLocation(
  file: string,
  line: number,
  column: number,
): { file: string; line: number; column: number } {
  // Node may have loaded the entry module and its imports before source maps
  // were enabled. Read the build's own map for those generated frames.
  const generatedFile = isAbsolute(file) ? resolve(file) : undefined;
  if (
    generatedFile?.startsWith(generatedRoot + sep) &&
    /^[-\w .\\/]+\.js$/.test(relative(generatedRoot, generatedFile))
  ) {
    try {
      const mapPath = generatedFile + ".map";
      const mapFile = lstatSync(mapPath);
      if (mapFile.isFile() && mapFile.size <= 2 * 1024 * 1024) {
        const map = new SourceMap(JSON.parse(readFileSync(mapPath, "utf8")));
        const origin = map.findOrigin(line, column);
        if ("fileName" in origin) {
          file = resolve(dirname(generatedFile), origin.fileName);
          line = origin.lineNumber;
          column = origin.columnNumber;
        }
      }
    } catch {
      // Keep the generated location when the optional map is unavailable.
    }
  }
  if (file.startsWith(projectRoot + sep))
    file = relative(projectRoot, file).split(sep).join("/");
  return { file, line, column };
}

function sourceFrame(stack: string): z.infer<typeof sourceSchema> | undefined {
  for (const frame of stack.split("\n").slice(1)) {
    const match = /^\s*at (?:(.+?) \()?(.+):(\d+):(\d+)\)?$/.exec(frame);
    if (!match) continue;
    const [, name, file, line, column] = match;
    const source = sourceSchema.safeParse({
      ...originalLocation(file, Number(line), Number(column)),
      function: name
        ? sanitizeExceptionText(name.replace(/^async /, ""), 180)
        : undefined,
    });
    if (source.success) return source.data;
  }
  return undefined;
}

/** Read only named error properties, never enumerate thrown objects or serialize them. */
export function captureExceptions(
  thrown: unknown,
): FatalEvidence["exceptions"] {
  const exceptions: FatalEvidence["exceptions"] = [];
  const seen = new Set<unknown>();
  let error: unknown = thrown;
  while (exceptions.length < MAX_CAUSES && !seen.has(error)) {
    seen.add(error);
    const field = (key: string): unknown => {
      try {
        return error instanceof Error ? Reflect.get(error, key) : undefined;
      } catch {
        return undefined;
      }
    };
    const text = (value: unknown, max: number): string | undefined =>
      typeof value === "string"
        ? sanitizeExceptionText(value, max) || undefined
        : undefined;
    const name =
      text(field("name"), 100) ??
      (error instanceof Error ? "Error" : "NonErrorThrow");
    const message = text(
      error instanceof Error ? field("message") : error,
      MAX_MESSAGE,
    );
    const rawStack = field("stack");
    const stack = text(rawStack, MAX_STACK);
    const code = field("code");
    const source =
      typeof rawStack === "string" ? sourceFrame(rawStack) : undefined;
    const cause = field("cause");
    const omissions: z.infer<typeof exceptionSchema>["omissions"] = [];
    if (!message) omissions.push("message");
    if (!stack) omissions.push("stack");
    if (!source) omissions.push("source");
    if (
      cause !== undefined &&
      (exceptions.length === MAX_CAUSES - 1 || seen.has(cause))
    )
      omissions.push("cause");
    exceptions.push({
      name,
      message,
      stack,
      source,
      code:
        typeof code === "string" && /^E[A-Z0-9_]{1,31}$/.test(code)
          ? code
          : undefined,
      omissions,
    });
    if (cause === undefined) break;
    error = cause;
  }
  return exceptions;
}
