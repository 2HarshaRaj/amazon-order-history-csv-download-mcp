/// <reference lib="dom" />
import type { Locator, Page } from "playwright";
import {
  amazonUrl,
  hasOrderIdentity,
  type DiscoveryFilter,
  type ListCursor,
  ResilientExportError,
} from "./resilient-proof";

export type Cursor = ListCursor;
export interface PageEvidence {
  declaredCount: number | null;
  next: string | null;
  disabledNext: boolean;
  lastVisiblePage: number;
  recordIds: string[];
}

function unproven(): never {
  throw new ResilientExportError("DISCOVERY_UNPROVEN");
}

export function listCursor(
  url: URL,
  filter: DiscoveryFilter,
): Cursor | undefined | null {
  const keys = ["timeFilter", "language", "page", "startIndex", "ref", "ref_"];
  const query = url.searchParams;
  if (
    url.pathname !== "/your-orders/orders" ||
    query.get("timeFilter") !== filter ||
    [...query].some(
      ([key, value]) =>
        !keys.includes(key) ||
        query.getAll(key).length !== 1 ||
        (!["timeFilter", "page", "startIndex"].includes(key) &&
          !/^[A-Za-z0-9_-]{1,120}$/.test(value)),
    )
  )
    return null;
  const used = (["page", "startIndex"] as const).filter((key) =>
    query.has(key),
  );
  if (used.length === 0) return undefined;
  if (used.length !== 1) return null;
  const kind = used[0];
  if (filter === "last30" && kind !== "page") return null;
  const raw = query.get(kind) ?? "";
  if (!/^(?:0|[1-9][0-9]{0,3})$/.test(raw)) return null;
  return { kind, value: Number(raw) };
}

export function advanceList(
  href: string,
  previousUrl: string,
  filter: DiscoveryFilter,
  previous: Cursor | undefined,
  records: number,
): { next: string; cursor: Cursor } {
  const url = amazonUrl(href, previousUrl);
  if (!url || url.pathname !== "/your-orders/orders")
    throw new ResilientExportError("ROUTE_UNSAFE");
  const cursor = listCursor(url, filter);
  if (!cursor || (previous && previous.kind !== cursor.kind)) return unproven();
  const expected = (previous?.value ?? 0) + (cursor.kind === "page" ? 1 : 10);
  if (
    cursor.value !== expected ||
    (cursor.kind === "startIndex" && records !== 10)
  )
    return unproven();
  return { next: url.href, cursor };
}

export async function readPageEvidence(
  page: Page,
  filter: DiscoveryFilter,
  pageNumber: number,
  cardSelector: string,
): Promise<PageEvidence> {
  const proof = await page.evaluate(
    ({ filter, pageNumber, cardSelector }) => {
      const current = (element: Element): boolean => {
        for (
          let node: Element | null = element;
          node;
          node = node.parentElement
        ) {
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
        return element.getClientRects().length > 0;
      };
      const text = (el: Element): string =>
        (el.textContent ?? "").replace(/\s+/g, " ").trim();
      const nodes = Array.from(document.body.querySelectorAll("*"));
      if (nodes.length > 20000) return null;
      const roots = nodes.filter(
        (el) =>
          el.matches(cardSelector) && !el.parentElement?.closest(cardSelector),
      );
      const recordIds: string[] = [];
      for (const root of roots) {
        const headers = root.querySelectorAll(
          '.order-header,.order-info,[data-component="orderHeader"]',
        );
        if (headers.length !== 1) return null;
        const walker = document.createTreeWalker(
          headers[0],
          NodeFilter.SHOW_TEXT,
        );
        const fields: string[] = [];
        while (walker.nextNode()) {
          if (
            !walker.currentNode.parentElement?.closest("script,style,template")
          )
            fields.push(walker.currentNode.textContent ?? "");
        }
        const content = fields.join(" ");
        const ids =
          content.match(
            /\b(?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/gi,
          ) ?? [];
        if (!current(root) || ids.length !== 1) return null;
        recordIds.push(ids[0].toLowerCase());
      }
      if (new Set(recordIds).size !== roots.length) return null;
      const selectors = Array.from(
        document.querySelectorAll<HTMLSelectElement>("select#time-filter"),
      );
      const select = selectors[0];
      const recent = filter === "last30";
      if (
        selectors.length > 1 ||
        (recent && !select) ||
        (select &&
          (select.closest(cardSelector) ||
            select.value !== filter ||
            select.selectedOptions.length !== 1 ||
            select.selectedOptions[0].disabled ||
            (recent &&
              !/^last 30 days$/i.test(text(select.selectedOptions[0])))))
      )
        return null;

      // The live count can be a plain text sibling of the filter control.
      // The styled dropdown may hide the native select inside that control.
      const countPattern = /^(0|[1-9]\d{0,4}) orders? placed in$/i;
      const ownedCount = (el: Element): boolean =>
        !!select &&
        !el.closest(cardSelector) &&
        !!el.parentElement?.contains(select);
      const counts = nodes.filter(
        (el) =>
          el.matches(".num-orders") ||
          (ownedCount(el) &&
            el.parentElement !== document.body &&
            !el.contains(select) &&
            el.matches("span,div,p,label,h1,h2,h3") &&
            current(el) &&
            countPattern.test(text(el)) &&
            !Array.from(el.children).some((child) => text(child) === text(el))),
      );
      const countElement = counts[0];
      let declaredCount: number | null = null;
      if (countElement) {
        const match =
          counts.length === 1 &&
          ownedCount(countElement) &&
          current(countElement) &&
          countPattern.exec(text(countElement));
        if (!match) return null;
        declaredCount = Number(match[1]);
      }

      // A singular count can resemble placement text. Exempt only the
      // exact element that just passed the selected-filter count proof.
      const singularCount =
        countElement &&
        declaredCount === 1 &&
        /^1 order placed in$/i.test(text(countElement))
          ? countElement
          : undefined;
      // A non-rendered noscript in a script-disabled document can still
      // contain active fallback markup. Require positive scripting evidence
      // and the parsed, text-only HTML form before ignoring its raw text.
      const scriptingEnabled =
        document.contentType === "text/html" &&
        window.matchMedia("(scripting: enabled)").matches;
      const inertNoscript = (el: Element): boolean => {
        const child = el.firstChild;
        if (
          !scriptingEnabled ||
          el.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
          el.localName !== "noscript" ||
          el.childNodes.length !== 1 ||
          child?.nodeType !== Node.TEXT_NODE ||
          el.getClientRects().length !== 0
        )
          return false;
        // display: contents can render text without creating an element box.
        const range = document.createRange();
        range.selectNodeContents(child);
        return range.getClientRects().length === 0;
      };
      if (
        nodes.some(
          (el) =>
            !el.closest(cardSelector) &&
            !el.closest("script,style,template") &&
            (el.matches('[data-component="orderCard"]') ||
              (el !== singularCount &&
                !inertNoscript(el) &&
                Array.from(el.childNodes).some(
                  (n) =>
                    n.nodeType === Node.TEXT_NODE &&
                    /\b(?:Order placed|Order\s*#)\b|\b(?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/i.test(
                      n.textContent ?? "",
                    ),
                ))),
        )
      )
        return null;

      const pagers = Array.from(document.querySelectorAll(".a-pagination"));
      if (pagers.length === 0)
        return {
          declaredCount,
          next: null,
          disabledNext: false,
          lastVisiblePage: 0,
          recordIds,
        };
      if (
        pagers.length !== 1 ||
        !current(pagers[0]) ||
        pagers[0].tagName !== "UL"
      )
        return null;
      const lastVisiblePage = Math.max(
        0,
        ...Array.from(pagers[0].children)
          .filter((el) => current(el) && /^\d+$/.test(text(el)))
          .map((el) => Number(text(el))),
      );
      const selectedPages = Array.from(
        pagers[0].querySelectorAll(".a-selected"),
      );
      if (
        (recent || selectedPages.length > 0) &&
        (selectedPages.length !== 1 ||
          selectedPages[0].parentElement !== pagers[0] ||
          selectedPages[0].tagName !== "LI" ||
          !current(selectedPages[0]) ||
          text(selectedPages[0]) !== String(pageNumber))
      )
        return null;
      const last = Array.from(pagers[0].querySelectorAll(".a-last"));
      const next = last[0];
      if (
        last.length !== 1 ||
        next.parentElement !== pagers[0] ||
        next.tagName !== "LI" ||
        !current(next) ||
        !/^Next(?:\s*[›»→])?$/i.test(text(next))
      )
        return null;
      // A second Next action anywhere in this pager is contradictory.
      if (
        Array.from(pagers[0].querySelectorAll("a,button")).some(
          (el) => !next.contains(el) && /^Next(?:\s*[›»→])?$/i.test(text(el)),
        )
      )
        return null;
      const controls = Array.from(
        next.querySelectorAll("a,button,[role='button']"),
      );
      const ariaDisabled = next.getAttribute("aria-disabled");
      if (next.classList.contains("a-disabled") || ariaDisabled === "true")
        return controls.length === 0 && ariaDisabled !== "false"
          ? {
              declaredCount,
              next: null,
              disabledNext: true,
              lastVisiblePage,
              recordIds,
            }
          : null;
      if (
        controls.length !== 1 ||
        controls[0].tagName !== "A" ||
        !current(controls[0]) ||
        controls[0].getAttribute("aria-disabled") === "true"
      )
        return null;
      const href = controls[0].getAttribute("href");
      return href
        ? {
            declaredCount,
            next: href,
            disabledNext: false,
            lastVisiblePage,
            recordIds,
          }
        : null;
    },
    { filter, pageNumber, cardSelector },
  );
  return proof ?? unproven();
}

export interface CardEvidence {
  header: string;
  hfcHref?: string;
  fullCancellation: boolean;
}

// Structural proof for resilience. Existing strict selection keeps its legacy
// layout tolerance. Product and route evidence here cannot authorize exclusion.
export async function readCardEvidence(
  card: Locator,
  id: string,
  cardSelector: string,
): Promise<CardEvidence> {
  const evidence = await card.evaluate(
    (root, { id, cardSelector }) => {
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
      const norm = (s: string): string => s.replace(/\s+/g, " ").trim();
      const raw = (el: Element): string => norm(el.textContent ?? "");
      const owns = (el: Element): boolean => el.closest(cardSelector) === root;
      const nodes = [root, ...Array.from(root.querySelectorAll("*"))];
      const headers = root.querySelectorAll(
        '.order-header,.order-info,[data-component="orderHeader"]',
      );
      const header = headers[0];
      if (
        nodes.length > 1500 ||
        headers.length !== 1 ||
        !owns(header) ||
        !current(header)
      )
        return null;
      const facts = nodes
        .filter((el) => !el.closest("script,style,template"))
        .flatMap((el) =>
          Array.from(el.childNodes)
            .filter((n) => n.nodeType === 3)
            .map((n) => n.textContent ?? ""),
        );
      const unfiltered = norm(facts.join(" "));
      if (
        unfiltered.length > 50000 ||
        unfiltered.match(/\bOrder placed\b/gi)?.length !== 1 ||
        nodes.some(
          (el) =>
            el.hasAttribute("data-order-id") &&
            el.getAttribute("data-order-id") !== id,
        )
      )
        return null;
      const ids =
        unfiltered.match(
          /\b(?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/gi,
        ) ?? [];
      if (ids.length !== 1 || ids[0] !== id) return null;
      const rendered = norm((header as HTMLElement).innerText);
      if (!/\bOrder\s*(?:#|ID\b|number\b)/i.test(rendered)) return null;

      const actions = nodes.filter(
        (el) => el.matches("a") && raw(el) === "View order details",
      );
      const action = actions[0];
      const product = nodes.filter(
        (el) =>
          el.matches(".yohtmlc-product-title") &&
          /^Google Play (?:Recharge Code|Gift Card)\b/i.test(raw(el)),
      );
      const imageLinks = nodes.filter(
        (el) => el.matches('a[href*="/dp/"]') && !!el.querySelector("img"),
      );
      const title = product[0]?.querySelector('a[href*="/dp/"]');
      const catalogueId = (
        element: Element | null | undefined,
      ): string | undefined => {
        if (!element) return undefined;
        try {
          const url = new URL(
            element.getAttribute("href") ?? "",
            root.ownerDocument.URL,
          );
          if (
            url.protocol !== "https:" ||
            !["www.amazon.in", "amazon.in"].includes(url.hostname) ||
            url.username ||
            url.password ||
            url.port ||
            url.hash
          )
            return undefined;
          return /^\/dp\/([A-Z0-9]{10})(?:\/|$)/.exec(url.pathname)?.[1];
        } catch {
          return undefined;
        }
      };
      const catalogue = catalogueId(title);
      const hfcHref =
        actions.length === 1 &&
        header.contains(action) &&
        owns(action) &&
        current(action) &&
        product.length === 1 &&
        !header.contains(product[0]) &&
        current(product[0]) &&
        owns(product[0]) &&
        !!catalogue &&
        imageLinks.length === 1 &&
        owns(imageLinks[0]) &&
        catalogueId(imageLinks[0]) === catalogue &&
        nodes.filter((el) =>
          el.matches('a[href*="/dp/"],a[href*="/gp/product/"]'),
        ).length === 2
          ? (action.getAttribute("href") ?? undefined)
          : undefined;
      const cancelled = nodes.filter(
        (el) =>
          el.tagName === "H3" && /^(?:Order )?cancel(?:led|ed)$/i.test(raw(el)),
      );
      return {
        header: rendered,
        hfcHref,
        fullCancellation:
          cancelled.length === 1 &&
          owns(cancelled[0]) &&
          current(cancelled[0]) &&
          !header.contains(cancelled[0]),
      };
    },
    { id, cardSelector },
  );
  return evidence ?? unproven();
}

export function isHfcUrl(url: URL, id: string): boolean {
  const query = url.searchParams;
  const keys = [...query.keys()];
  const required = [
    "orderId",
    "marketplaceId",
    "ingress",
    "idempotencyId",
    "useCase",
  ];
  return (
    url.pathname === "/pay/transaction-details" &&
    hasOrderIdentity(url, id) &&
    query.get("orderId") === id &&
    query.get("ingress") === "HFC_ORDER_HISTORY" &&
    query.get("useCase") === "hfc_google_play_recharge" &&
    required.every((key) => query.getAll(key).length === 1) &&
    keys.every(
      (key) =>
        (required.includes(key) || key === "ref" || key === "ref_") &&
        query.getAll(key).length === 1 &&
        /^[\x21-\x7e]{1,512}$/.test(query.get(key) ?? ""),
    ) &&
    !(query.has("ref") && query.has("ref_"))
  );
}
