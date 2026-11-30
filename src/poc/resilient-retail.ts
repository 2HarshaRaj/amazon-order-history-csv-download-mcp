/// <reference lib="dom" />
import type { Page } from "playwright";
import type { Item } from "../core/types/item";
import { extractAsinFromUrl } from "../core/types/item";
import { parseHeaderTotalText } from "./order-total";
import { amazonUrl, ResilientExportError } from "./resilient-proof";

export async function rejectConflictingDetailIdentity(
  page: Page,
  orderId: string,
): Promise<void> {
  const valid = await page.evaluate((expected) => {
    const nodes = Array.from(document.body.querySelectorAll("*"));
    if (nodes.length > 12000) return false;
    if (
      nodes.some(
        (el) =>
          el.hasAttribute("data-order-id") &&
          el.getAttribute("data-order-id") !== expected,
      )
    )
      return false;
    const text = nodes
      .filter((el) => !el.closest("script,style,template"))
      .flatMap((el) =>
        Array.from(el.childNodes)
          .filter((node) => node.nodeType === 3)
          .map((node) => node.textContent ?? ""),
      )
      .join(" ");
    return Array.from(
      text.matchAll(
        /\bOrder\s*(?:#|ID\b|number\b)\s*:?[\s#]*((?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))/gi,
      ),
    ).every((match) => match[1] === expected);
  }, orderId);
  if (!valid) throw new ResilientExportError("ROUTE_UNSAFE");
}

/** Revalidate the modern reader against explicit owned INR and all item rows.
 * Its legacy fallbacks may synthesize zero from an absent price. */
export async function verifyResilientRetailItems(
  page: Page,
  items: Item[],
): Promise<void> {
  const proof = await page.evaluate(() => {
    const current = (el: Element): boolean => {
      for (let node: Element | null = el; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (
          node.hasAttribute("hidden") ||
          node.getAttribute("aria-hidden") === "true" ||
          style.display === "none" ||
          ["hidden", "collapse"].includes(style.visibility) ||
          style.opacity === "0" ||
          style.textDecorationLine.includes("line-through") ||
          node.matches("s,del,strike")
        )
          return false;
      }
      return el.getClientRects().length > 0;
    };
    const text = (el: Element): string =>
      (el.textContent ?? "").replace(/\s+/g, " ").trim();
    const region = '[data-component="purchasedItems"]';
    const containers = Array.from(document.querySelectorAll(region));
    const rows: Element[] = [];
    if (!containers.length || containers.length > 100) return null;
    for (const container of containers) {
      if (!current(container) || container.parentElement?.closest(region))
        return null;
      const itemRows = Array.from(
        container.querySelectorAll(".a-fixed-left-grid"),
      );
      if (
        itemRows.some((row) =>
          itemRows.some((other) => other !== row && other.contains(row)),
        )
      )
        return null;
      const scopes = itemRows.length ? itemRows : [container];
      const fields = Array.from(
        container.querySelectorAll(
          '[data-component="itemTitle"], [data-component="unitPrice"], [data-component="quantity"], .od-item-view-qty',
        ),
      );
      if (
        fields.some((field) => !scopes.some((scope) => scope.contains(field)))
      )
        return null;
      rows.push(...scopes);
    }
    if (rows.length > 100) return null;
    return rows.map((row) => {
      const titles = row.querySelectorAll(
        '[data-component="itemTitle"] a[href]',
      );
      const title = titles[0];
      const prices = row.querySelectorAll('[data-component="unitPrice"]');
      const price = prices[0];
      if (
        titles.length !== 1 ||
        !current(title) ||
        !text(title) ||
        prices.length !== 1 ||
        !current(price) ||
        price.querySelector("s,del,strike")
      )
        return null;
      const format = /^(?:₹|INR\s*)\s*[\d,]+(?:\.\d{1,2})?$/;
      const values = [price, ...Array.from(price.querySelectorAll("span"))]
        .filter((node) => current(node) && format.test(text(node)))
        .map(text);
      const quantities = Array.from(
        row.querySelectorAll('[data-component="quantity"], .od-item-view-qty'),
      );
      if (
        !values.length ||
        quantities.length > 1 ||
        quantities.some(
          (node) =>
            !current(node) ||
            !/^(?:(?:Qty|Quantity)\s*:\s*)?[1-9]\d*$/i.test(text(node)),
        )
      )
        return null;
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
  });
  if (
    !proof ||
    !items.length ||
    proof.length !== items.length ||
    proof.some((row, index) => {
      if (!row) return true;
      const link = amazonUrl(row.href, page.url());
      const item = items[index];
      return (
        !link ||
        !/^\/(?:dp|gp\/product)\/[A-Z0-9]{10}(?:\/|$)/.test(link.pathname) ||
        extractAsinFromUrl(link.href) !== item.asin ||
        row.name !== item.name ||
        !Number.isSafeInteger(row.quantity) ||
        row.quantity !== item.quantity ||
        row.values.some(
          (value) =>
            parseHeaderTotalText("Total " + value)?.amount !==
            item.unitPrice.amount,
        )
      );
    })
  )
    throw new ResilientExportError("SYSTEMIC_FAILURE");
}
