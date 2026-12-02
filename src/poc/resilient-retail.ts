/// <reference lib="dom" />
import type { Page } from "playwright";
import type { Item } from "../core/types/item";
import { extractAsinFromUrl } from "../core/types/item";
import { parseHeaderTotalText } from "./order-total";
import { amazonUrl, ResilientExportError } from "./resilient-proof";
import { safeDiagnosticTitle, type FailureDiagnostics } from "./failure-diagnostics";
import {
  MAX_RETAIL_ROWS,
  resilientRetailFailure,
  type RetailComparisonReason,
  type RetailDomReason,
} from "./resilient-retail-diagnostics";

export async function rejectConflictingDetailIdentity(
  page: Page,
  orderId: string,
  trace?: FailureDiagnostics,
): Promise<void> {
  const conflict = await page.evaluate((expected) => {
    const nodes = Array.from(document.body.querySelectorAll("*"));
    if (nodes.length > 12000) return {};
    const idPattern = /^(?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
    const owner = nodes.find(el =>
      el.hasAttribute("data-order-id") && el.getAttribute("data-order-id") !== expected);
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
    trace?.compare({ field: "detail-order-id", expected: orderId, actual: conflict.actual });
    throw new ResilientExportError("ROUTE_UNSAFE");
  }
}

type RetailRow = {
  name: string;
  href: string;
  values: string[];
  quantity: number;
};
type RowRejection = { reason: RetailDomReason; matchCount?: number };
type RetailProof =
  | { reason: RetailDomReason; containerCount?: number }
  | Array<RetailRow | RowRejection | null>
  | null;

/** Revalidate the modern reader against explicit owned INR and all item rows.
 * Its legacy fallbacks may synthesize zero from an absent price. */
export async function verifyResilientRetailItems(
  page: Page,
  items: Item[],
  trace?: FailureDiagnostics,
): Promise<void> {
  const proof = await page.evaluate((limit): RetailProof => {
    const current = (
      el: Element,
      representation?: "offscreen" | "visual",
    ): boolean => {
      for (let node: Element | null = el; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (
          node.hasAttribute("hidden") ||
          (node.getAttribute("aria-hidden") === "true" &&
            !(node === el && representation === "visual")) ||
          style.display === "none" ||
          ["hidden", "collapse"].includes(style.visibility) ||
          (style.opacity === "0" &&
            !(node === el && representation === "offscreen")) ||
          style.textDecorationLine.includes("line-through") ||
          node.matches("s,del,strike") ||
          (representation !== undefined &&
            (node.matches("[inert],template,noscript") ||
              style.contentVisibility === "hidden")) ||
          (representation === "visual" &&
            (style.clip !== "auto" || style.clipPath !== "none" ||
              style.maskImage !== "none" || style.filter !== "none"))
        )
          return false;
      }
      if (representation === "visual") {
        // Check the text box as well as ancestor styles. aria-hidden on the
        // visual leaf does not make its price invisible.
        if (/^rgba\(.+,\s*0\)$/.test(getComputedStyle(el).color)) return false;
        const range = document.createRange();
        range.selectNodeContents(el);
        const rect = range.getBoundingClientRect();
        let { top, right, bottom, left } = rect;
        for (let node: Element | null = el; node; node = node.parentElement) {
          if (node === document.body || node === document.documentElement) break;
          const style = getComputedStyle(node);
          const box = node.getBoundingClientRect();
          if (style.overflowX === "hidden" || style.overflowX === "clip") {
            left = Math.max(left, box.left);
            right = Math.min(right, box.right);
          }
          if (style.overflowY === "hidden" || style.overflowY === "clip") {
            top = Math.max(top, box.top);
            bottom = Math.min(bottom, box.bottom);
          }
        }
        return right > left && bottom > top;
      }
      if (representation === "offscreen" && getComputedStyle(el).opacity !== "0")
        return false;
      return el.getClientRects().length > 0;
    };
    const text = (el: Element): string =>
      (el.textContent ?? "").replace(/\s+/g, " ").trim();
    const region = '[data-component="purchasedItems"]';
    const containers = Array.from(document.querySelectorAll(region));
    const rows: Element[] = [];
    if (!containers.length)
      return { reason: "RETAIL_CONTAINERS_MISSING", containerCount: 0 };
    if (containers.length > limit) return { reason: "RETAIL_CONTAINER_LIMIT" };
    for (const container of containers) {
      if (!current(container))
        return {
          reason: "RETAIL_CONTAINER_NOT_CURRENT",
          containerCount: containers.length,
        };
      if (container.parentElement?.closest(region))
        return {
          reason: "RETAIL_CONTAINER_NESTED",
          containerCount: containers.length,
        };
      const itemRows = Array.from(
        container.querySelectorAll(".a-fixed-left-grid"),
      );
      if (
        itemRows.some((row) =>
          itemRows.some((other) => other !== row && other.contains(row)),
        )
      )
        return {
          reason: "RETAIL_ROW_SCOPES_OVERLAP",
          containerCount: containers.length,
        };
      const scopes = itemRows.length ? itemRows : [container];
      const fields = Array.from(
        container.querySelectorAll(
          '[data-component="itemTitle"], [data-component="unitPrice"], [data-component="quantity"], .od-item-view-qty',
        ),
      );
      if (
        fields.some((field) => !scopes.some((scope) => scope.contains(field)))
      )
        return {
          reason: "RETAIL_FIELDS_UNOWNED",
          containerCount: containers.length,
        };
      rows.push(...scopes);
    }
    if (rows.length > limit) return { reason: "RETAIL_ROW_LIMIT" };
    const boundedCount = (count: number): number | undefined =>
      count <= limit ? count : undefined;
    return rows.map((row): RetailRow | RowRejection => {
      const titles = row.querySelectorAll(
        '[data-component="itemTitle"] a[href]',
      );
      const title = titles[0];
      const prices = row.querySelectorAll('[data-component="unitPrice"]');
      const price = prices[0];
      if (titles.length !== 1)
        return {
          reason: "RETAIL_TITLE_COUNT",
          matchCount: boundedCount(titles.length),
        };
      if (!current(title)) return { reason: "RETAIL_TITLE_NOT_CURRENT" };
      if (!text(title)) return { reason: "RETAIL_TITLE_EMPTY" };
      if (prices.length !== 1)
        return {
          reason: "RETAIL_PRICE_COUNT",
          matchCount: boundedCount(prices.length),
        };
      if (!current(price)) return { reason: "RETAIL_PRICE_NOT_CURRENT" };
      if (price.querySelector("s,del,strike"))
        return { reason: "RETAIL_PRICE_STRUCK_DESCENDANT" };
      const format = /^(?:₹|INR\s*)\s*[\d,]+(?:\.\d{1,2})?$/;
      let values: string[];
      const paired = price.querySelector(
        '.a-price .a-offscreen,.a-price [aria-hidden="true"]',
      ) || Array.from(price.querySelectorAll(".a-price.a-text-price")).some(
        (wrapper) => Array.from(wrapper.children)
          .filter((child) => format.test(text(child))).length > 1,
      );
      if (paired) {
        // Account for every child and text node in both owning elements. A
        // malformed pair must not fall through to the single-price reader.
        const wrapper = price.firstElementChild;
        const [offscreen, visual] = Array.from(wrapper?.children ?? []);
        const hasOwnText = (el: Element): boolean =>
          Array.from(el.childNodes).some(
            (node) => node.nodeType === Node.TEXT_NODE && !!node.textContent?.trim(),
          );
        const isPriceLeaf = (el: Element): boolean =>
          el.childNodes.length === 1 &&
          el.firstChild?.nodeType === Node.TEXT_NODE &&
          format.test(text(el));
        if (
          price.childElementCount !== 1 || hasOwnText(price) ||
          !wrapper?.matches("span.a-price.a-text-price") ||
          wrapper.childElementCount !== 2 || hasOwnText(wrapper) ||
          !offscreen.matches("span.a-offscreen") ||
          !visual.matches('span[aria-hidden="true"]:not(.a-offscreen)') ||
          !isPriceLeaf(offscreen) || !isPriceLeaf(visual)
        ) return { reason: "RETAIL_PRICE_PAIR_STRUCTURE" };
        if (
          !current(offscreen, "offscreen") ||
          !current(visual, "visual")
        ) return { reason: "RETAIL_PRICE_PAIR_NOT_CURRENT" };
        values = [text(offscreen), text(visual)];
      } else {
        values = [price, ...Array.from(price.querySelectorAll("span"))]
          .filter((node) => current(node) && format.test(text(node)))
          .map(text);
      }
      const quantities = Array.from(
        row.querySelectorAll('[data-component="quantity"], .od-item-view-qty'),
      );
      if (!values.length) return { reason: "RETAIL_PRICE_EVIDENCE_MISSING" };
      if (quantities.length > 1)
        return {
          reason: "RETAIL_QUANTITY_COUNT",
          matchCount: boundedCount(quantities.length),
        };
      const quantity = quantities[0];
      if (quantity && !current(quantity))
        return { reason: "RETAIL_QUANTITY_NOT_CURRENT" };
      if (
        quantity &&
        !/^(?:(?:Qty|Quantity)\s*:\s*)?[1-9]\d*$/i.test(text(quantity))
      )
        return { reason: "RETAIL_QUANTITY_FORMAT" };
      return {
        name: text(title),
        href: title.getAttribute("href") ?? "",
        values,
        // In this specific modern layout quantity badges are omitted for one unit.
        quantity: quantities.length
          ? Number(/\d+/.exec(text(quantities[0]))?.[0])
          : 1,
      };
    });
  }, MAX_RETAIL_ROWS);

  if (!proof)
    throw resilientRetailFailure({
      stage: "retail-comparison",
      reason: "RETAIL_PROOF_MISSING",
    });
  if (!Array.isArray(proof))
    throw resilientRetailFailure({
      stage: "retail-dom",
      reason: proof.reason,
      containerCount: proof.containerCount,
    });

  const counts = {
    rowCount: proof.length <= MAX_RETAIL_ROWS ? proof.length : undefined,
    itemCount: items.length <= MAX_RETAIL_ROWS ? items.length : undefined,
  };
  const reject = (reason: RetailComparisonReason, rowIndex?: number): never => {
    throw resilientRetailFailure({
      stage: "retail-comparison",
      reason,
      rowIndex,
      ...counts,
    });
  };
  if (!items.length) reject("RETAIL_ITEMS_EMPTY");
  if (proof.length !== items.length) reject("RETAIL_ITEM_COUNT_MISMATCH");

  // A later DOM row rejection must not mask an earlier row comparison failure.
  proof.forEach((row, index): void => {
    trace?.item(index);
    const rowIndex = index < MAX_RETAIL_ROWS ? index : undefined;
    if (!row) return reject("RETAIL_ROW_INVALID", rowIndex);
    if ("reason" in row)
      throw resilientRetailFailure({
        stage: "retail-dom",
        reason: row.reason,
        matchCount: row.matchCount,
        rowIndex,
        ...counts,
      });
    const link = amazonUrl(row.href, page.url());
    const item = items[index];
    if (!link) return reject("RETAIL_PRODUCT_URL_UNSAFE", rowIndex);
    if (!/^\/(?:dp|gp\/product)\/[A-Z0-9]{10}(?:\/|$)/.test(link.pathname))
      return reject("RETAIL_PRODUCT_PATH_INVALID", rowIndex);
    const asin = extractAsinFromUrl(link.href);
    if (asin !== item.asin) {
      trace?.compare({ field: "retail-asin", actual: asin, expected: /^[A-Z0-9]{10}$/.test(item.asin ?? "") ? item.asin : undefined });
      return reject("RETAIL_ASIN_MISMATCH", rowIndex);
    }
    if (row.name !== item.name) {
      trace?.compare({ field: "retail-title", actual: safeDiagnosticTitle(row.name), expected: safeDiagnosticTitle(item.name) });
      return reject("RETAIL_NAME_MISMATCH", rowIndex);
    }
    if (!Number.isSafeInteger(row.quantity))
      return reject("RETAIL_QUANTITY_UNSAFE", rowIndex);
    if (row.quantity !== item.quantity) {
      trace?.compare({ field: "retail-quantity", actual: row.quantity, expected: item.quantity });
      return reject("RETAIL_QUANTITY_MISMATCH", rowIndex);
    }
    if (
      item.unitPrice.currency !== "INR" ||
      row.values.some(
        (value) =>
          parseHeaderTotalText("Total " + value)?.amount !==
          item.unitPrice.amount,
      )
    ) {
      trace?.compare({
        field: "retail-unit-price-paise",
        actual: row.values.slice(0, 12).map(value => {
          const amount = parseHeaderTotalText("Total " + value)?.amount;
          return amount === undefined ? null : Math.round(amount * 100);
        }),
        expected: Number.isSafeInteger(Math.round(item.unitPrice.amount * 100))
          ? Math.round(item.unitPrice.amount * 100) : undefined,
      });
      return reject("RETAIL_PRICE_MISMATCH", rowIndex);
    }
  });
}
