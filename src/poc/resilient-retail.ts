/// <reference lib="dom" />
import type { Page } from "playwright";
import { amazonUrl, ResilientExportError } from "./resilient-proof";
import type { FailureDiagnostics } from "./failure-diagnostics";
import {
  MAX_RETAIL_REPRESENTATIONS,
  MAX_RETAIL_ROWS,
  MAX_RETAIL_TEXT,
  resilientRetailFailure,
  retailRepresentation,
  type ResilientRetailDiagnostic,
  type RetailFieldReason,
  type RetailScopeReason,
} from "./resilient-retail-diagnostics";

export async function rejectConflictingDetailIdentity(
  page: Page,
  orderId: string,
  trace?: FailureDiagnostics,
): Promise<void> {
  const conflict = await page.evaluate((expected) => {
    const nodes = Array.from(document.body.querySelectorAll("*"));
    if (nodes.length > 12000) return {};
    const idPattern =
      /^(?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
    const owner = nodes.find(
      (el) =>
        el.hasAttribute("data-order-id") &&
        el.getAttribute("data-order-id") !== expected,
    );
    if (owner) {
      const actual = owner.getAttribute("data-order-id") ?? "";
      return { actual: idPattern.test(actual) ? actual : undefined };
    }
    const text = nodes
      .filter((el) => !el.closest("script,style,template"))
      .flatMap((el) =>
        Array.from(el.childNodes)
          .filter((node) => node.nodeType === 3)
          .map((node) => node.textContent ?? ""),
      )
      .join(" ");
    const mismatch = Array.from(
      text.matchAll(
        /\bOrder\s*(?:#|ID\b|number\b)\s*:?[\s#]*((?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))/gi,
      ),
    ).find((match) => match[1] !== expected);
    return mismatch ? { actual: mismatch[1] } : null;
  }, orderId);
  if (conflict) {
    trace?.compare({
      field: "detail-order-id",
      expected: orderId,
      actual: conflict.actual,
    });
    throw new ResilientExportError("ROUTE_UNSAFE");
  }
}

type Representations = {
  values: string[];
  blocked: number;
  omitted: boolean;
  roleConflict: boolean;
};
type RetailRow = {
  name: string;
  href: string;
  productLinks: string[];
  declaredAsins: string[];
  quantity: Representations | null;
  unitPrice: Representations;
  lineTotal: Representations | null;
};
type ScopeFailure = {
  reason: RetailScopeReason;
  matchCount?: number;
  expectedCount?: number;
  rowIndex?: number;
  rowCount?: number;
  containerCount?: number;
};
type RetailSnapshot =
  | ScopeFailure
  | {
      documentTime: number;
      containerCount: number;
      rows: RetailRow[];
    };
type RetailField = "quantity" | "unit-price" | "line-total";
type RetailMoney = { amount: number; currency: "INR" };
type RetailItem = {
  asin: string;
  productName: string;
  quantity: number;
  unitPrice: RetailMoney;
  itemTotal: RetailMoney;
};

export class RetailItemFactsError extends Error {
  constructor(readonly documentTime: number) {
    super("RETAIL_ITEM_FACTS_UNVERIFIED");
    this.name = "RetailItemFactsError";
  }
}

export function parseRetailQuantity(value: string): number | undefined {
  const match =
    /^(?:(?:qty|quantity)(?:\s*[:=]\s*|\s+))?([0-9]+)(?:\.0+)?(?:\s*units?)?$/i.exec(
      value.trim(),
    );
  const quantity = Number(match?.[1]);
  return Number.isSafeInteger(quantity) && quantity > 0 ? quantity : undefined;
}

function pricePaise(
  value: string,
  field: "unit-price" | "line-total",
): number | undefined {
  const label =
    field === "unit-price"
      ? /^(?:unit price|price per unit|per unit)\s*:?\s*/i
      : /^(?:line|item) total\s*:?\s*/i;
  const match =
    /^(?:₹|INR\s*)\s*(\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.(\d{1,2}))?$/i.exec(
      value.replace(label, "").replace(/\s*([,.])\s*/g, "$1"),
    );
  if (!match) return undefined;
  const paise =
    Number(match[1].replace(/,/g, "")) * 100 +
    Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(paise) &&
    Math.round((paise / 100) * 100) === paise
    ? paise
    : undefined;
}

/** One snapshot owns both the merchandise partition and all row facts.
 * Scope or identity failures are fatal even when another row has ambiguous facts.
 */
export async function readResilientRetailItems(
  page: Page,
  trace?: FailureDiagnostics,
): Promise<RetailItem[]> {
  const proof = await page.evaluate(
    ({ rowLimit, textLimit, valueLimit }): RetailSnapshot => {
      const rawTextLimit = 16000;
      const region = '[data-component="purchasedItems"]';
      const titleSelector = '[data-component="itemTitle"]';
      const quantitySelector = '[data-component="quantity"], .od-item-view-qty';
      const unitSelector = '[data-component="unitPrice"]';
      const lineSelector =
        '[data-component="lineTotal"], [data-component="itemTotal"]';
      const priceSelector = unitSelector + "," + lineSelector;
      const fields = [
        titleSelector,
        quantitySelector,
        priceSelector,
        '[data-component="itemImage"], .yohtmlc-item',
      ].join(",");
      const roles = quantitySelector + "," + priceSelector;
      const historical =
        's,del,strike,.a-text-strike,[data-a-strike="true"],[data-component="originalPrice"],[data-component="listPrice"]';
      const unassignedFact =
        /^\s*(?:(?:qty|quantity)\b|(?:line\s+total|item\s+total|unit\s+price)\b|(?:₹|INR\b|[$€£])\s*\d)/i;
      const normalize = (text: string): string =>
        text.replace(/\s+/g, " ").trim();
      const evidenceWalker = (root: Element): TreeWalker =>
        document.createTreeWalker(
          root,
          NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
          (node) =>
            node instanceof Element &&
            node.matches("script,style,template,noscript")
              ? NodeFilter.FILTER_REJECT
              : NodeFilter.FILTER_ACCEPT,
        );
      const styles = new Map<Element, CSSStyleDeclaration>();
      const style = (node: Element): CSSStyleDeclaration => {
        const cached = styles.get(node);
        if (cached) return cached;
        const computed = getComputedStyle(node);
        styles.set(node, computed);
        return computed;
      };
      const current = (
        element: Element,
        mode: "scope" | "visual" | "accessible",
      ): boolean => {
        const offscreen =
          mode === "accessible" ? element.closest(".a-offscreen") : null;
        for (
          let node: Element | null = element;
          node;
          node = node.parentElement
        ) {
          const css = style(node);
          if (
            node.matches("[hidden],[inert],script,style,template,noscript") ||
            (mode !== "visual" &&
              node.getAttribute("aria-hidden") === "true") ||
            node.matches(historical) ||
            css.display === "none" ||
            ["hidden", "collapse"].includes(css.visibility) ||
            css.contentVisibility === "hidden" ||
            css.textDecorationLine.includes("line-through") ||
            (Number(css.opacity) === 0 && !offscreen?.contains(node)) ||
            (mode === "visual" &&
              (css.clip !== "auto" ||
                css.clipPath !== "none" ||
                css.maskImage !== "none" ||
                /\bopacity\(0(?:%|\.0+)?\)/.test(css.filter)))
          )
            return false;
        }
        return true;
      };
      const renderedText = (node: Text): boolean => {
        const parent = node.parentElement;
        if (!parent || /^rgba\(.+,\s*0\)$/.test(style(parent).color))
          return false;
        const range = document.createRange();
        range.selectNodeContents(node);
        let { top, right, bottom, left } = range.getBoundingClientRect();
        for (
          let el: Element | null = parent;
          el && el !== document.body;
          el = el.parentElement
        ) {
          const css = style(el);
          if (
            !["clip", "hidden"].includes(css.overflowX) &&
            !["clip", "hidden"].includes(css.overflowY)
          )
            continue;
          const rect = el.getBoundingClientRect();
          if (["clip", "hidden"].includes(css.overflowX)) {
            left = Math.max(left, rect.left);
            right = Math.min(right, rect.right);
          }
          if (["clip", "hidden"].includes(css.overflowY)) {
            top = Math.max(top, rect.top);
            bottom = Math.min(bottom, rect.bottom);
          }
        }
        return right > left && bottom > top;
      };

      const containers = Array.from(document.querySelectorAll(region));
      const scope = { containerCount: Math.min(containers.length, rowLimit) };
      if (!containers.length)
        return {
          ...scope,
          reason: "RETAIL_CONTAINERS_MISSING",
          expectedCount: 1,
        };
      if (containers.length > rowLimit)
        return { ...scope, reason: "RETAIL_SCOPE_LIMIT" };
      const rows: Element[] = [];
      const rowOwners = new Set<Element>();
      let scopeNodes = 0;
      for (const container of containers) {
        if (!current(container, "scope"))
          return { ...scope, reason: "RETAIL_CONTAINER_NOT_CURRENT" };
        if (container.parentElement?.closest(region))
          return { ...scope, reason: "RETAIL_CONTAINER_NESTED" };
        // Bound the merchandise traversal independently of unrelated page content.
        const evidence = evidenceWalker(container);
        while (evidence.nextNode()) {
          if (++scopeNodes > 24000)
            return { ...scope, reason: "RETAIL_SCOPE_LIMIT" };
        }
        if (
          container.closest(
            '.order-card,.js-order-card,[data-component="orderCard"],#od-subtotals,[role="dialog"],.a-popover',
          )
        )
          return { ...scope, reason: "RETAIL_FIELDS_UNOWNED" };
        const grids = Array.from(
          container.querySelectorAll(".a-fixed-left-grid"),
        );
        if (
          grids.some(
            (row) =>
              row.parentElement?.closest(".a-fixed-left-grid") &&
              container.contains(
                row.parentElement.closest(".a-fixed-left-grid"),
              ),
          )
        )
          return { ...scope, reason: "RETAIL_ROW_SCOPES_OVERLAP" };
        for (const row of grids.length ? grids : [container]) {
          rows.push(row);
          rowOwners.add(row);
        }
      }
      if (rows.length > rowLimit)
        return { ...scope, reason: "RETAIL_ROW_LIMIT" };
      const rowScope = { ...scope, rowCount: rows.length };
      const owner = (el: Element): Element | undefined => {
        for (let node: Element | null = el; node; node = node.parentElement) {
          if (rowOwners.has(node)) return node;
        }
        return undefined;
      };
      // Explicit retail fields outside the partition and product links between
      // rows are positive evidence that the recognized scopes are incomplete.
      const productPath = /\/(?:dp|gp\/product|gp\/aw\/d)\//i;
      const unowned = Array.from(
        document.querySelectorAll(
          fields + "," + region + " a[href],.a-fixed-left-grid a[href]",
        ),
      ).filter(
        (el) =>
          (el.matches(fields) ||
            productPath.test(el.getAttribute("href") ?? "")) &&
          !owner(el),
      );
      if (unowned.length)
        return {
          ...rowScope,
          reason: "RETAIL_FIELDS_UNOWNED",
          matchCount: Math.min(unowned.length, rowLimit),
          expectedCount: 0,
        };
      for (const container of containers) {
        const textNodes = evidenceWalker(container);
        for (
          let node = textNodes.nextNode();
          node;
          node = textNodes.nextNode()
        ) {
          if (
            node.nodeType === Node.TEXT_NODE &&
            node.parentElement &&
            !owner(node.parentElement) &&
            unassignedFact.test(node.nodeValue ?? "")
          )
            return {
              ...rowScope,
              reason: "RETAIL_FIELDS_UNOWNED",
              matchCount: 1,
              expectedCount: 0,
            };
        }
      }

      const collect = (
        roots: Element[],
        role: string,
        conflictingRole?: string,
      ): Representations => {
        const values: string[] = [];
        let blocked = 0;
        let omitted = roots.length > valueLimit;
        let roleConflict = false;
        const keep = (raw: string): void => {
          if (raw.length > rawTextLimit) {
            omitted = true;
            return;
          }
          const value = normalize(raw);
          if (!value) return;
          if (values.length >= valueLimit || value.length > textLimit)
            omitted = true;
          else values.push(value);
        };
        type TextStream = { text: string; flow?: Element };
        const append = (
          stream: TextStream,
          raw: string,
          element: Element,
          boundary: Element,
        ): void => {
          if (raw.trim()) {
            let flow = element;
            while (
              flow !== boundary &&
              flow.parentElement &&
              /^(?:inline|contents)/.test(style(flow).display)
            ) {
              flow = flow.parentElement;
            }
            // Separate distinct blocks without splitting inline currency glyphs.
            if (stream.flow && stream.flow !== flow) stream.text += " ";
            stream.flow = flow;
          }
          stream.text += raw;
        };
        for (const root of roots.slice(0, valueLimit)) {
          const priorValues = values.length;
          if (
            conflictingRole &&
            (root.querySelector(conflictingRole) ||
              root.parentElement?.closest(conflictingRole))
          ) {
            roleConflict = true;
          }
          if (
            !current(root, "scope") &&
            !(root.matches(".a-offscreen") && current(root, "accessible"))
          ) {
            blocked++;
            continue;
          }
          const accessible = new Map<Element, TextStream>();
          const visual: TextStream = { text: "" };
          const content = evidenceWalker(root);
          for (let node: Node | null = root; node; node = content.nextNode()) {
            const element =
              node.nodeType === Node.ELEMENT_NODE
                ? (node as Element)
                : node.parentElement;
            if (!element || element.closest(role) !== root) continue;
            if (node.nodeType === Node.ELEMENT_NODE) {
              if (element.hasAttribute("aria-label")) {
                if (current(element, "accessible"))
                  keep(element.getAttribute("aria-label") ?? "");
                else blocked++;
              }
              if (!element.matches("br")) continue;
            }
            const raw =
              node.nodeType === Node.ELEMENT_NODE
                ? " "
                : (node.nodeValue ?? "");
            if (raw.length > rawTextLimit) {
              omitted = true;
              break;
            }
            const screenReader = element.closest(".a-offscreen");
            if (screenReader && root.contains(screenReader)) {
              if (raw.trim() && !current(element, "accessible")) blocked++;
              else {
                const stream = accessible.get(screenReader) ?? { text: "" };
                append(stream, raw, element, screenReader);
                accessible.set(screenReader, stream);
              }
            } else if (
              raw.trim() &&
              (!current(element, "visual") || !renderedText(node as Text))
            ) {
              blocked++;
            } else {
              append(visual, raw, element, root);
            }
            if (
              blocked > rowLimit ||
              visual.text.length > textLimit ||
              accessible.size > valueLimit ||
              (screenReader &&
                (accessible.get(screenReader)?.text.length ?? 0) > textLimit)
            ) {
              omitted = true;
              break;
            }
          }
          keep(visual.text);
          for (const stream of accessible.values()) keep(stream.text);
          if (values.length === priorValues && !root.querySelector(role))
            blocked++;
        }
        return {
          values,
          blocked: Math.min(blocked, rowLimit),
          omitted,
          roleConflict,
        };
      };

      const snapshot: RetailRow[] = [];
      for (const [rowIndex, row] of rows.entries()) {
        const candidates = row.querySelectorAll(titleSelector);
        const titleLinks = candidates[0]?.querySelectorAll("a[href]");
        const title = titleLinks?.[0];
        const context = { ...rowScope, rowIndex };
        if (candidates.length !== 1 || titleLinks?.length !== 1 || !title)
          return {
            ...context,
            reason: "RETAIL_TITLE_COUNT",
            expectedCount: 1,
            matchCount: Math.min(
              candidates.length === 1
                ? (titleLinks?.length ?? 0)
                : candidates.length,
              rowLimit,
            ),
          };
        if (!current(row, "scope") || !current(title, "scope"))
          return { ...context, reason: "RETAIL_TITLE_NOT_CURRENT" };
        if (candidates[0].querySelector(roles))
          return { ...context, reason: "RETAIL_FIELDS_UNOWNED" };
        const titleText = evidenceWalker(title);
        let titleLength = 0;
        for (
          let node = titleText.nextNode();
          node;
          node = titleText.nextNode()
        ) {
          if (node.nodeType !== Node.TEXT_NODE) continue;
          titleLength += node.nodeValue?.length ?? 0;
          if (titleLength > rawTextLimit)
            return { ...context, reason: "RETAIL_SCOPE_LIMIT" };
          if (
            node.nodeValue?.trim() &&
            node.parentElement &&
            (!current(node.parentElement, "visual") ||
              !renderedText(node as Text))
          )
            return { ...context, reason: "RETAIL_TITLE_NOT_CURRENT" };
        }
        const name = normalize((title as HTMLElement).innerText ?? "");
        if (!name || name.length > 300)
          return { ...context, reason: "RETAIL_TITLE_EMPTY" };

        const productLinks: string[] = [];
        for (const link of Array.from(row.querySelectorAll("a[href]"))) {
          const href = link.getAttribute("href") ?? "";
          if (link === title || !productPath.test(href)) continue;
          if (!link.querySelector("img") || href.length > 1200)
            return { ...context, reason: "RETAIL_FIELDS_UNOWNED" };
          const linkText = evidenceWalker(link);
          for (
            let node = linkText.nextNode();
            node;
            node = linkText.nextNode()
          ) {
            if (
              node.nodeType === Node.TEXT_NODE &&
              /\S/.test(node.nodeValue ?? "")
            )
              return { ...context, reason: "RETAIL_FIELDS_UNOWNED" };
          }
          productLinks.push(href);
        }
        const href = title.getAttribute("href") ?? "";
        const declaredAsins = [
          row,
          ...Array.from(row.querySelectorAll("[data-asin]")),
        ]
          .filter((el) => el.hasAttribute("data-asin"))
          .map((el) => el.getAttribute("data-asin") ?? "");
        if (
          productLinks.length > valueLimit ||
          declaredAsins.length > valueLimit ||
          href.length > 1200 ||
          declaredAsins.some((asin) => asin.length > 10)
        )
          return { ...context, reason: "RETAIL_SCOPE_LIMIT" };

        // Money or a quantity declaration in the row outside its semantic role
        // cannot be borrowed or ignored to produce a reconciled record.
        const textNodes = evidenceWalker(row);
        for (
          let node = textNodes.nextNode();
          node;
          node = textNodes.nextNode()
        ) {
          const parent = node.parentElement;
          if (
            node.nodeType !== Node.TEXT_NODE ||
            !parent ||
            parent.closest(roles + "," + titleSelector + "," + historical)
          )
            continue;
          if (unassignedFact.test(node.nodeValue ?? ""))
            return { ...context, reason: "RETAIL_FIELDS_UNOWNED" };
        }
        const quantities = Array.from(row.querySelectorAll(quantitySelector));
        const unit = Array.from(row.querySelectorAll(unitSelector));
        const line = Array.from(row.querySelectorAll(lineSelector));
        snapshot.push({
          name,
          href,
          productLinks,
          declaredAsins,
          quantity: quantities.length
            ? collect(quantities, quantitySelector)
            : null,
          unitPrice: collect(
            unit,
            unitSelector,
            lineSelector + "," + quantitySelector,
          ),
          lineTotal: line.length
            ? collect(line, lineSelector, unitSelector + "," + quantitySelector)
            : null,
        });
      }
      return { ...scope, documentTime: performance.timeOrigin, rows: snapshot };
    },
    {
      rowLimit: MAX_RETAIL_ROWS,
      textLimit: MAX_RETAIL_TEXT,
      valueLimit: MAX_RETAIL_REPRESENTATIONS,
    },
  );

  const fatal = (diagnostic: ResilientRetailDiagnostic): never => {
    trace?.recordRetail(diagnostic);
    throw resilientRetailFailure(diagnostic);
  };
  if (!("rows" in proof)) return fatal({ stage: "retail-scope", ...proof });
  const counts = {
    containerCount: proof.containerCount,
    rowCount: proof.rows.length,
  };
  const base = page.url();

  const identified = proof.rows.map((row, rowIndex) => {
    const context = { stage: "retail-scope" as const, rowIndex, ...counts };
    const link = amazonUrl(row.href, base);
    if (!link)
      return fatal({ ...context, reason: "RETAIL_PRODUCT_URL_UNSAFE" });
    const asin = /^\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/|$)/.exec(
      link.pathname,
    )?.[1];
    if (!asin)
      return fatal({ ...context, reason: "RETAIL_PRODUCT_PATH_INVALID" });
    const aliases = row.productLinks.map((href) => {
      const url = amazonUrl(href, base);
      return /^\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?:\/|$)/.exec(
        url?.pathname ?? "",
      )?.[1];
    });
    for (const actual of [...aliases, ...row.declaredAsins]) {
      if (actual !== asin)
        return fatal({
          ...context,
          reason: "RETAIL_PRODUCT_IDENTITY_CONFLICT",
          expectedAsin: asin,
          actualAsin: /^[A-Z0-9]{10}$/.test(actual ?? "") ? actual : undefined,
        });
    }
    return { ...row, asin };
  });

  return identified.map((row, rowIndex): RetailItem => {
    const reject = (
      reason: RetailFieldReason,
      field: RetailField,
      evidence: Representations,
      parsed: Array<number | undefined>,
      expectedValue?: number,
    ): never => {
      const diagnostic: ResilientRetailDiagnostic = {
        stage: "retail-field",
        reason,
        ...counts,
        rowIndex,
        asin: row.asin,
        field,
        expectedValue,
        expected:
          field === "quantity"
            ? "positive-integer"
            : field === "unit-price"
              ? "current-inr-unit-price"
              : "current-inr-line-total",
        actual: evidence.values.map((value, index) =>
          retailRepresentation(value, parsed[index]),
        ),
        blockedCount: evidence.blocked,
        omitted: evidence.omitted ? true : undefined,
      };
      trace?.recordRetail(diagnostic);
      throw new RetailItemFactsError(proof.documentTime);
    };
    const read = (evidence: Representations, field: RetailField): number => {
      const quantity = field === "quantity";
      const parsed = evidence.values.map((value) =>
        quantity ? parseRetailQuantity(value) : pricePaise(value, field),
      );
      const first = parsed[0];
      if (evidence.roleConflict)
        return reject("RETAIL_PRICE_ROLE", field, evidence, parsed);
      if (!evidence.values.length && !quantity && !evidence.omitted)
        return reject("RETAIL_PRICE_EVIDENCE_MISSING", field, evidence, parsed);
      if (
        evidence.blocked ||
        evidence.omitted ||
        first === undefined ||
        parsed.includes(undefined)
      )
        return reject(
          quantity ? "RETAIL_QUANTITY_FORMAT" : "RETAIL_PRICE_FORMAT",
          field,
          evidence,
          parsed,
        );
      if (parsed.some((value) => value !== first))
        return reject(
          quantity ? "RETAIL_QUANTITY_CONFLICT" : "RETAIL_PRICE_CONFLICT",
          field,
          evidence,
          parsed,
        );
      return first;
    };

    // The modern purchasedItems layout omits the quantity badge for one unit.
    // This convention applies only after every row and field has an owner.
    const quantity = row.quantity === null ? 1 : read(row.quantity, "quantity");
    const unit = read(row.unitPrice, "unit-price");
    const total = unit * quantity;
    if (
      !Number.isSafeInteger(total) ||
      Math.round((total / 100) * 100) !== total
    )
      return reject(
        "RETAIL_LINE_TOTAL_UNSAFE",
        "unit-price",
        row.unitPrice,
        row.unitPrice.values.map(() => unit),
      );
    if (row.lineTotal) {
      const observed = read(row.lineTotal, "line-total");
      if (observed !== total)
        return reject(
          "RETAIL_LINE_TOTAL_CONFLICT",
          "line-total",
          row.lineTotal,
          row.lineTotal.values.map(() => observed),
          total,
        );
    }
    return {
      asin: row.asin,
      productName: row.name,
      quantity,
      unitPrice: { amount: unit / 100, currency: "INR" },
      itemTotal: { amount: total / 100, currency: "INR" },
    };
  });
}
