/// <reference lib="dom" />
import type { Page } from "playwright";
import type { Money } from "../core/types/money";
import { hasVerifiedDetailTotal } from "./order-total";
import {
  amazonUrl,
  hasOrderIdentity,
  ResilientExportError,
} from "./resilient-proof";
import type { FailureDiagnostics } from "./failure-diagnostics";
import {
  MAX_RETAIL_REPRESENTATIONS,
  MAX_RETAIL_ANCESTOR_DEPTH,
  MAX_RETAIL_ROWS,
  MAX_RETAIL_TEXT,
  resilientRetailFailure,
  retailRepresentation,
  type ResilientRetailDiagnostic,
  type RetailFieldReason,
  type RetailQuantityEvidence,
  type RetailScopeReason,
  type RetailScopeSelector,
} from "./resilient-retail-diagnostics";

const DETAIL_ID_LABEL =
  /\bOrder\s*(?:#|ID\b|number\b)\s*:?[\s#]*((?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))/i;

export async function rejectConflictingDetailIdentity(
  page: Page,
  orderId: string,
  trace?: FailureDiagnostics,
): Promise<{ documentTime: number }> {
  const conflict = await page.evaluate(
    ({ expected, labelPattern }) => {
      if (document.body.getElementsByTagName("*").length > 12000) return {};
      const owner = [
        document.body,
        ...Array.from(document.body.querySelectorAll("[data-order-id]")),
      ].find(
        (el) =>
          el.hasAttribute("data-order-id") &&
          el.getAttribute("data-order-id") !== expected,
      );
      const idPattern =
        /^(?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
      if (owner) {
        const actual = owner.getAttribute("data-order-id") ?? "";
        return { actual: idPattern.test(actual) ? actual : undefined };
      }
      const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
        (node) =>
          node instanceof Element && node.matches("script,style,template")
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_ACCEPT,
      );
      const text: string[] = [];
      const inlineText: string[] = [];
      const blockParents = new Map<Element, Element>();
      let previousBlock: Element | undefined;
      let textLength = 0;
      let visited = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (++visited > 24000) return {};
        if (!(node instanceof Text) || !node.parentElement) continue;
        const value = node.data;
        textLength += value.length;
        if (textLength > 240000) return {};
        text.push(value);
        const parent = node.parentElement;
        let block = blockParents.get(parent);
        if (!block) {
          block = parent;
          while (
            block.parentElement &&
            /^(?:inline|contents)/.test(getComputedStyle(block).display)
          )
            block = block.parentElement;
          blockParents.set(parent, block);
        }
        if (previousBlock !== block) inlineText.push(" ");
        inlineText.push(value);
        previousBlock = block;
      }
      const idLabel = new RegExp(labelPattern, "gi");
      // The raw scan retains concealed declarations and supports inline splits.
      const mismatch = [text.join(" "), inlineText.join("")]
        .flatMap((value) => Array.from(value.matchAll(idLabel)))
        .find((match) => match[1] !== expected);
      return mismatch
        ? { actual: mismatch[1] }
        : { documentTime: performance.timeOrigin };
    },
    { expected: orderId, labelPattern: DETAIL_ID_LABEL.source },
  );
  if (conflict.documentTime === undefined) {
    trace?.compare({
      field: "detail-order-id",
      expected: orderId,
      actual: conflict.actual,
    });
    throw new ResilientExportError("ROUTE_UNSAFE");
  }
  return { documentTime: conflict.documentTime };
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
  quantity: {
    rootCount: number;
    emptyPlaceholder: boolean;
    representations: Representations;
  } | null;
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
  ownership?: Extract<
    ResilientRetailDiagnostic,
    { stage: "retail-scope" }
  >["ownership"];
};
type RetailDetailProof = {
  orderId: string;
  documentTime: number;
  total: Money;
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
  detailProof?: RetailDetailProof,
): Promise<RetailItem[]> {
  const detailUrl = detailProof && amazonUrl(page.url());
  const verifiedDetail =
    detailProof &&
    detailUrl &&
    hasVerifiedDetailTotal(page, detailProof.orderId, detailProof.total) &&
    ["/gp/your-account/order-details", "/your-orders/order-details"].includes(
      detailUrl.pathname,
    ) &&
    hasOrderIdentity(detailUrl, detailProof.orderId)
      ? {
          orderId: detailProof.orderId,
          documentTime: detailProof.documentTime,
          url: page.url(),
        }
      : undefined;
  const proof = await page.evaluate(
    ({
      rowLimit,
      textLimit,
      valueLimit,
      depthLimit,
      verifiedDetail,
      labelPattern,
    }): RetailSnapshot => {
      const rawTextLimit = 16000;
      const region = '[data-component="purchasedItems"]';
      const shipment = '[data-component="shipments"]';
      const shipmentGrid = '[data-component="shipmentsLeftGrid"]';
      const orderCard = '[data-component="orderCard"]';
      const cardSelector = orderCard + ",.order-card,.js-order-card";
      const summaryBoundaries: [RetailScopeSelector, string][] = [
        ["detail-summary", "#od-subtotals"],
        ["order-summary", '[data-component="orderSummary"],.orderSummary'],
        ["payment-summary", '[data-component="paymentSummary"]'],
        [
          "payment-plan-summary",
          '[data-component="viewPaymentPlanSummaryWidget"]',
        ],
        [
          "list-header",
          '.order-header,.order-info,[data-component="orderHeader"]',
        ],
      ];
      const blockedBoundaries: [RetailScopeSelector, string][] = [
        ["legacy-order-card", ".order-card"],
        ["js-order-card", ".js-order-card"],
        ...summaryBoundaries,
        [
          "dialog",
          'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]',
        ],
        ["popover", ".a-popover,.a-popover-content,[popover]"],
      ];
      const titleSelector = '[data-component="itemTitle"]';
      const quantitySelector =
        '[data-component="quantity"], .od-item-view-qty, input[name="quantity" i]';
      const quantityAttributes = "[data-quantity],[data-qty]";
      const quantityControls =
        'input,select,textarea,button,output,[role="spinbutton"]';
      const isAlternateQuantity = (element: Element): boolean => {
        if (element.matches(quantityAttributes)) return true;
        if (!element.matches(quantityControls)) return false;
        return ["name", "aria-label"].some((attribute) =>
          /^(?:qty|quantity)$/i.test(
            element.getAttribute(attribute)?.trim() ?? "",
          ),
        );
      };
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
      const renderedText = (
        node: Text,
        identitySlice?: { start: number; end: number },
      ): boolean => {
        const parent = node.parentElement;
        if (!parent || /^rgba\(.+,\s*0\)$/.test(style(parent).color))
          return false;
        const range = document.createRange();
        range.selectNodeContents(node);
        if (identitySlice) {
          range.setStart(node, identitySlice.start);
          range.setEnd(node, identitySlice.end);
        }
        let { top, right, bottom, left } = range.getBoundingClientRect();
        const original = { top, right, bottom, left };
        let fixed = false;
        for (
          let el: Element | null = parent;
          el && el !== document.body;
          el = el.parentElement
        ) {
          const css = style(el);
          fixed ||= css.position === "fixed";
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
        if (identitySlice) {
          // Identity must be visible in full. Ordinary scrollable page content
          // can be below the viewport, unlike fixed content outside the window.
          return (
            right > left &&
            bottom > top &&
            left === original.left &&
            top === original.top &&
            right === original.right &&
            bottom === original.bottom &&
            (fixed
              ? left >= 0 &&
                top >= 0 &&
                right <= innerWidth &&
                bottom <= innerHeight
              : left + scrollX >= 0 && top + scrollY >= 0)
          );
        }
        return right > left && bottom > top;
      };

      const detailIdentity = (
        expected: string,
      ): {
        owners: Set<Element | null>;
        conflict: boolean;
      } => {
        const owners = new Set<Element | null>();
        const boundary = [
          ...blockedBoundaries.map(([, selector]) => selector),
          shipment,
          shipmentGrid,
          region,
          ".a-offscreen",
          '[aria-hidden="true" i]',
        ].join(",");
        const ownerSelector = cardSelector + ",[data-order-id]";
        const label = new RegExp(labelPattern + "(?![A-Z0-9-])", "gi");
        type Fragment = { node: Text; offset: number; length: number };
        let fragments: Fragment[] = [];
        let stream = "";
        let flow: Element | undefined;
        let owner: Element | null = null;
        let conflict = false;
        let labels = 0;
        const finish = (): void => {
          for (const match of stream.matchAll(label)) {
            if (++labels > rowLimit) break;
            if (match[1] !== expected) {
              conflict = true;
              continue;
            }
            const start = match.index ?? 0;
            const end = start + match[0].length;
            const visible = fragments.every(({ node, offset, length }) => {
              const from = Math.max(start - offset, 0);
              const to = Math.min(end - offset, length);
              if (from >= to || !node.data.slice(from, to).trim()) return true;
              const parent = node.parentElement;
              return (
                !!parent &&
                !parent.closest(boundary) &&
                current(parent, "scope") &&
                current(parent, "visual") &&
                renderedText(node, { start: from, end: to })
              );
            });
            if (visible) owners.add(owner);
          }
          fragments = [];
          stream = "";
        };
        const walker = evidenceWalker(document.body);
        let visited = 0;
        let textLength = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (++visited > 24000 || labels > rowLimit)
            return { owners: new Set(), conflict };
          if (!(node instanceof Text) || !node.parentElement) {
            if (
              node instanceof Element &&
              node.hasAttribute("data-order-id") &&
              node.getAttribute("data-order-id") !== expected
            )
              conflict = true;
            if (
              node instanceof HTMLBRElement ||
              (stream &&
                node instanceof Element &&
                !/^(?:inline|contents)/.test(style(node).display))
            )
              finish();
            continue;
          }
          const value = node.data;
          textLength += value.length;
          if (textLength > 240000) return { owners: new Set(), conflict };
          const parent = node.parentElement;
          let block = parent;
          while (
            block.parentElement &&
            /^(?:inline|contents)/.test(style(block).display)
          )
            block = block.parentElement;
          const textOwner = parent.closest(ownerSelector);
          if (flow !== block || owner !== textOwner) finish();
          flow = block;
          owner = textOwner;
          fragments.push({ node, offset: stream.length, length: value.length });
          stream += value;
        }
        finish();
        if (labels > rowLimit) owners.clear();
        return { owners, conflict };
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
      const shipmentRows = new Set<Element>();
      const sameDetail =
        verifiedDetail?.documentTime === performance.timeOrigin &&
        verifiedDetail.url === location.href
          ? verifiedDetail
          : undefined;
      const identity = sameDetail && detailIdentity(sameDetail.orderId);
      const shipmentScopes = Array.from(document.querySelectorAll(shipment));
      const shipmentGrids = Array.from(document.querySelectorAll(shipmentGrid));
      const cards = Array.from(document.querySelectorAll(cardSelector));
      const componentId = (
        node: Element,
      ):
        | "purchased-items"
        | "shipments"
        | "shipments-left-grid"
        | undefined => {
        if (node.matches(region)) return "purchased-items";
        if (node.matches(shipment)) return "shipments";
        if (node.matches(shipmentGrid)) return "shipments-left-grid";
        return undefined;
      };
      const identityConflict = (node: Element): boolean =>
        !!verifiedDetail &&
        node.hasAttribute("data-order-id") &&
        node.getAttribute("data-order-id") !== verifiedDetail.orderId;
      const boundaryFailure = (
        selector: RetailScopeSelector,
        origin: Element,
        depth: number,
        conflict: boolean,
      ): ScopeFailure => ({
        ...scope,
        reason: "RETAIL_FIELDS_UNOWNED",
        ownership: {
          selector,
          relation: depth === 0 ? "self" : "ancestor",
          depth,
          component: componentId(origin),
          identityConflict: conflict,
          wrapperCount: Math.min(cards.length, rowLimit),
          shipmentCount: Math.min(shipmentScopes.length, rowLimit),
          gridCount: Math.min(shipmentGrids.length, rowLimit),
        },
      });
      const blockedBoundary = (
        node: Element,
      ): RetailScopeSelector | undefined =>
        blockedBoundaries.find(([, selector]) => node.matches(selector))?.[0];
      let ownedWrapper: Element | undefined;
      let scopeNodes = 0;
      for (const container of containers) {
        const ancestors: Element[] = [];
        for (
          let node: Element | null = container;
          node;
          node = node.parentElement
        ) {
          if (ancestors.length > depthLimit)
            return { ...scope, reason: "RETAIL_SCOPE_LIMIT" };
          ancestors.push(node);
        }
        const conflict =
          identity?.conflict === true || ancestors.some(identityConflict);
        const blockedDepth = ancestors.findIndex(
          (node) => blockedBoundary(node) !== undefined,
        );
        if (blockedDepth >= 0) {
          const selector = blockedBoundary(ancestors[blockedDepth]);
          if (selector)
            return boundaryFailure(selector, container, blockedDepth, conflict);
        }
        const wrappers = ancestors.filter((node) => node.matches(orderCard));
        const gridsOnPath = ancestors.filter((node) =>
          node.matches(shipmentGrid),
        );
        const shipmentsOnPath = ancestors.filter((node) =>
          node.matches(shipment),
        );
        const [wrapper] = wrappers;
        const [grid] = gridsOnPath;
        const [section] = shipmentsOnPath;
        const ownedShipment =
          !!identity &&
          (identity.owners.has(null) ||
            ancestors.some((node) => identity.owners.has(node))) &&
          !conflict &&
          gridsOnPath.length === 1 &&
          shipmentsOnPath.length === 1 &&
          grid.contains(container) &&
          section.contains(grid) &&
          current(grid, "scope") &&
          current(section, "scope");
        if (wrapper) {
          const wrapperDepth = ancestors.indexOf(wrapper);
          if (
            !ownedShipment ||
            wrappers.length !== 1 ||
            cards.length !== 1 ||
            !wrapper.contains(section) ||
            !current(wrapper, "scope") ||
            containers.some((candidate) => !wrapper.contains(candidate))
          )
            return boundaryFailure(
              "order-card-component",
              container,
              wrapperDepth,
              conflict,
            );
          if (!ownedWrapper) {
            for (const [selectorId, selector] of summaryBoundaries) {
              const summary = wrapper.querySelector(selector);
              if (summary)
                return boundaryFailure(selectorId, summary, 0, conflict);
            }
            const ownedIdentityConflict = Array.from(
              wrapper.querySelectorAll("[data-order-id]"),
            ).some(identityConflict);
            if (ownedIdentityConflict)
              return boundaryFailure(
                "order-card-component",
                container,
                wrapperDepth,
                true,
              );
            if (
              shipmentScopes.length > rowLimit ||
              shipmentGrids.length > rowLimit
            )
              return { ...scope, reason: "RETAIL_SCOPE_LIMIT" };
            if (
              shipmentScopes.some(
                (candidate) =>
                  !wrapper.contains(candidate) ||
                  !shipmentGrids.some((child) => candidate.contains(child)),
              ) ||
              shipmentGrids.some(
                (candidate) =>
                  !wrapper.contains(candidate) ||
                  !containers.some((child) => candidate.contains(child)),
              )
            )
              return boundaryFailure(
                "order-card-component",
                container,
                wrapperDepth,
                conflict,
              );
            ownedWrapper = wrapper;
          }
        }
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
        const grids = Array.from(
          container.querySelectorAll(".a-fixed-left-grid"),
        );
        if (wrapper && !grids.length)
          return boundaryFailure(
            "order-card-component",
            container,
            ancestors.indexOf(wrapper),
            conflict,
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
          if (ownedShipment && grids.length && (wrapper || cards.length === 0))
            shipmentRows.add(row);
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
      const declarations = Array.from(
        document.querySelectorAll(
          fields +
            "," +
            region +
            " a[href],.a-fixed-left-grid a[href]" +
            (ownedWrapper ? "," + orderCard + " a[href]" : ""),
        ),
      ).filter(
        (el) =>
          el.matches(fields) || productPath.test(el.getAttribute("href") ?? ""),
      );
      const unowned = declarations.filter((el) => !owner(el));
      if (unowned.length)
        return {
          ...rowScope,
          reason: "RETAIL_FIELDS_UNOWNED",
          matchCount: Math.min(unowned.length, rowLimit),
          expectedCount: 0,
        };
      for (const declaration of declarations) {
        for (
          let node: Element | null = declaration, depth = 0;
          node;
          node = node.parentElement, depth++
        ) {
          if (depth > depthLimit)
            return { ...rowScope, reason: "RETAIL_SCOPE_LIMIT" };
          if (node.matches(region)) break; // The container and its ancestors were checked above.
          const selector =
            blockedBoundary(node) ??
            (node.matches(orderCard) ? "order-card-component" : undefined);
          if (selector)
            return {
              ...rowScope,
              ...boundaryFailure(
                selector,
                declaration,
                depth,
                identityConflict(node),
              ),
            };
        }
      }
      for (const container of ownedWrapper ? [ownedWrapper] : containers) {
        const textNodes = evidenceWalker(container);
        let visited = 0;
        for (
          let node = textNodes.nextNode();
          node;
          node = textNodes.nextNode()
        ) {
          if (++visited > 24000)
            return { ...rowScope, reason: "RETAIL_SCOPE_LIMIT" };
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
        const quantityRole = role === quantitySelector;
        const alternateQuantity =
          "input,select,textarea,button,script,style,template,noscript,[role],[aria-labelledby],[aria-describedby],[aria-valuenow],[aria-valuetext],[title],[value]," +
          quantityAttributes;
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
            quantityRole &&
            (root.matches(alternateQuantity) ||
              root.querySelector(alternateQuantity))
          )
            blocked++;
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
          if (
            values.length === priorValues &&
            (quantityRole || !root.querySelector(role))
          )
            blocked++;
        }
        return {
          values,
          blocked: Math.min(blocked, rowLimit),
          omitted,
          roleConflict,
        };
      };

      const emptyQuantityPlaceholder = (root: Element): boolean => {
        if (
          root.tagName !== "DIV" ||
          !root.matches('[data-component="quantity"]') ||
          root.parentElement?.closest(quantitySelector) ||
          root.closest(
            priceSelector + ',[data-component="itemImage"],a,button,label',
          ) ||
          !current(root, "scope") ||
          !current(root, "visual") ||
          !Array.from(root.getClientRects()).some((rect) => rect.width > 0) ||
          ["::before", "::after"].some(
            (pseudo) => getComputedStyle(root, pseudo).content !== "none",
          )
        )
          return false;
        // A bare component can reserve the badge slot without declaring a value.
        // Inspect raw nodes and attributes, including things the text collector skips.
        const blank = (raw: string): boolean =>
          raw.length <= textLimit && /^[\t\n\r ]*$/.test(raw);
        return (
          Array.from(root.attributes).every(
            ({ name, value }) =>
              name === "data-component" ||
              (name === "class" && value === "") ||
              (name === "aria-label" && blank(value)),
          ) &&
          root.childNodes.length <= valueLimit &&
          Array.from(root.childNodes).every(
            (node) =>
              node.nodeType === Node.TEXT_NODE && blank(node.nodeValue ?? ""),
          ) &&
          (root.textContent?.length ?? 0) <= textLimit
        );
      };
      const quantitySnapshot = (row: Element): RetailRow["quantity"] => {
        const roots: Element[] = [];
        const templates: HTMLTemplateElement[] = [];
        let declarationCount = 0;
        let blocked = 0;
        const inspect = (element: Element, inert: boolean): void => {
          if (element instanceof HTMLTemplateElement) templates.push(element);
          const primary = element.matches(quantitySelector);
          const alternate = isAlternateQuantity(element);
          if (!primary && !alternate) return;
          declarationCount++;
          if (alternate || inert) blocked++;
          if (primary && !inert && roots.length < valueLimit)
            roots.push(element);
        };
        let visited = 0;
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_ELEMENT);
        inspect(row, false);
        for (
          let element = walker.nextNode();
          element;
          element = walker.nextNode()
        ) {
          if (++visited > 24000 || declarationCount > valueLimit) break;
          inspect(element as Element, false);
        }
        // Template content is outside ordinary selector traversal. It cannot
        // supply quantity, but any declaration prevents applying omission.
        let templateNodes = 0;
        for (
          let index = 0;
          index < templates.length &&
          index < valueLimit &&
          declarationCount <= valueLimit;
          index++
        ) {
          const walker = document.createTreeWalker(
            templates[index].content,
            NodeFilter.SHOW_ELEMENT,
          );
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (
              ++templateNodes > rowLimit ||
              templates.length > valueLimit ||
              declarationCount > valueLimit
            )
              break;
            inspect(node as Element, true);
          }
          if (templateNodes > rowLimit) break;
        }
        const incomplete =
          visited > 24000 ||
          declarationCount > valueLimit ||
          templates.length > valueLimit ||
          templateNodes > rowLimit;
        if (!declarationCount && !incomplete) return null;
        // Keep the raw count and completeness checks before separating the
        // decorative slot from active quantity declarations.
        const placeholders =
          shipmentRows.has(row) && !incomplete
            ? roots.filter(emptyQuantityPlaceholder)
            : [];
        const placeholder =
          placeholders.length === 1 ? placeholders[0] : undefined;
        const representations = collect(
          placeholder ? roots.filter((root) => root !== placeholder) : roots,
          quantitySelector,
        );
        representations.blocked = Math.min(
          representations.blocked + blocked,
          rowLimit,
        );
        representations.omitted ||= incomplete;
        return {
          rootCount: Math.min(declarationCount, rowLimit),
          emptyPlaceholder:
            placeholder !== undefined && declarationCount === 1,
          representations,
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
        const unit = Array.from(row.querySelectorAll(unitSelector));
        const line = Array.from(row.querySelectorAll(lineSelector));
        snapshot.push({
          name,
          href,
          productLinks,
          declaredAsins,
          quantity: quantitySnapshot(row),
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
      depthLimit: MAX_RETAIL_ANCESTOR_DEPTH,
      verifiedDetail,
      labelPattern: DETAIL_ID_LABEL.source,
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
    const quantityEvidence: RetailQuantityEvidence = {
      state:
        row.quantity === null
          ? "absent"
          : row.quantity.emptyPlaceholder
            ? "provably-empty"
            : "present-unusable",
      rootCount: row.quantity?.rootCount ?? 0,
    };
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
        quantityEvidence,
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

    // The shipment variant can retain an empty slot for the same omitted badge.
    // Both forms use the layout convention after merchandise ownership succeeds.
    let quantity = 1;
    if (row.quantity && !row.quantity.emptyPlaceholder) {
      quantity = read(row.quantity.representations, "quantity");
      quantityEvidence.state = "explicit-valid";
    }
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
