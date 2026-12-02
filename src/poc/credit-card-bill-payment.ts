/// <reference lib="dom" />
import type { Locator } from "playwright";
import { z } from "zod/v4";
import { DiagnosticError } from "./failure-diagnostics";
import {
  attachDiscoveryDiagnostic,
  discoveryDiagnosticSchema,
} from "./resilient-discovery-diagnostics";

// A familiar catalogue link identifies a candidate when its other facts fail.
export const CREDIT_CARD_BILL_ASIN = "B07X6GNBNT";
const BILL_TYPE = "hfc_credit_card";
const rejection = discoveryDiagnosticSchema.pick({
  predicate: true,
  matchCount: true,
});
const classification = z.union([z.enum(["none", "verified"]), rejection]);

export function unverifiedCreditCardBill(cause?: unknown): DiagnosticError {
  return new DiagnosticError(
    "list",
    "LIST_CREDIT_CARD_BILL_UNVERIFIED",
    "Credit-card bill payment card could not be independently verified.",
    "validation",
    { cause },
  );
}

/** Inspect owned list facts and link attributes without following either action. */
export async function verifyCreditCardBillPaymentCard(
  card: Locator,
  orderId: string | undefined,
  cardSelector: string,
): Promise<boolean> {
  const result = await card
    .evaluate(
      (
        root,
        { orderId, cardSelector, asin, billType },
      ): "none" | "verified" | z.infer<typeof rejection> => {
        const titleSelector =
          '.yohtmlc-product-title,[data-component="itemTitle"]';
        const normalize = (value: string | null): string =>
          (value ?? "").replace(/\s+/g, " ").trim();
        const rendered = (element: Element): string =>
          normalize((element as HTMLElement).innerText);
        const owns = (element: Element): boolean =>
          element.closest(cardSelector) === root;
        const current = (element: Element): boolean => {
          if (!owns(element) || !element.getClientRects().length) return false;
          for (
            let node: Element | null = element;
            node;
            node = node.parentElement
          ) {
            const style = getComputedStyle(node);
            if (
              node.matches(
                "[hidden],[inert],[aria-hidden=true],s,del,strike,template,noscript",
              ) ||
              style.display === "none" ||
              ["hidden", "collapse"].includes(style.visibility) ||
              style.opacity === "0" ||
              style.textDecorationLine.includes("line-through")
            )
              return false;
          }
          return true;
        };
        const url = (link: Element): URL | undefined => {
          const href = link.getAttribute("href");
          if (!href || href.length > 2500) return undefined;
          try {
            return new URL(href, root.ownerDocument.URL);
          } catch {
            return undefined;
          }
        };
        const safe = (link: URL | undefined): link is URL =>
          Boolean(
            link &&
            link.protocol === "https:" &&
            ["www.amazon.in", "amazon.in"].includes(link.hostname) &&
            link.origin === root.ownerDocument.location.origin &&
            !link.username &&
            !link.password &&
            !link.port &&
            !link.hash,
          );
        const keyName = (key: string): string =>
          key.toLowerCase().replace(/[-_]/g, "");
        const typeKey = (key: string): boolean =>
          ["usecase", "transactiontype", "paymenttype", "type"].includes(
            keyName(key),
          );
        const inspectedPath = (url: URL | undefined): string => {
          const path = url?.pathname ?? "";
          try {
            return decodeURIComponent(path);
          } catch {
            return path;
          }
        };
        const links = Array.from(root.querySelectorAll("a[href]"), (link) => ({
          link,
          url: url(link),
        }));
        const catalogue = links.flatMap((link) => {
          const product =
            /\/(?:dp|gp\/product|gp\/aw\/d)\/([a-z0-9]{10})(?:\/|$)/i.exec(
              inspectedPath(link.url),
            );
          return product ? [{ ...link, asin: product[1].toUpperCase() }] : [];
        });
        const payLabel = "Pay Bill Again";
        const actionLabel = (action: Element): string =>
          action.matches("input")
            ? normalize(action.getAttribute("value"))
            : rendered(action) || normalize(action.getAttribute("aria-label"));
        const visibleLabel = (element: Element): string => {
          const textNodes = document.createTreeWalker(
            element,
            NodeFilter.SHOW_TEXT,
          );
          const fragments: string[] = [];
          while (textNodes.nextNode()) {
            const parent = textNodes.currentNode.parentElement;
            if (parent && current(parent))
              fragments.push(textNodes.currentNode.textContent ?? "");
          }
          return normalize(fragments.join(""));
        };
        const pay = Array.from(
          root.querySelectorAll(
            'a[href],button,input[type="button"],input[type="submit"],[role="button"]',
          ),
        ).filter(
          (element) =>
            !element.closest(titleSelector) &&
            [
              actionLabel(element),
              normalize(element.textContent),
              normalize(element.getAttribute("aria-label")),
            ].some((label) => label.toLowerCase() === payLabel.toLowerCase()),
        );
        const claimsBill = (link: URL | undefined): boolean =>
          [...(link?.searchParams ?? [])].some(
            ([key, value]) => typeKey(key) && value.toLowerCase() === billType,
          );
        const typedBill = links.some((link) => claimsBill(link.url));
        if (
          !typedBill &&
          !pay.length &&
          !catalogue.some((link) => link.asin === asin)
        )
          return "none";

        const nodeCount = root.querySelectorAll("*").length;
        if (nodeCount > 1500)
          return {
            predicate: "BILL_CARD_BOUND",
            matchCount: Math.min(nodeCount, 100000),
          };
        const headers = Array.from(
          root.querySelectorAll(
            '.order-header,.order-info,[data-component="orderHeader"]',
          ),
        );
        const header = headers[0];
        if (headers.length !== 1 || !current(header))
          return {
            predicate: "BILL_HEADER_OWNERSHIP",
            matchCount: headers.length,
          };
        const ids =
          rendered(header).match(/\b[A-Z0-9]{3}-\d{7}-\d{7}\b/gi) ?? [];
        if (
          !orderId ||
          !/^\d{3}-\d{7}-\d{7}$/.test(orderId) ||
          ids.length !== 1 ||
          ids[0] !== orderId
        )
          return { predicate: "BILL_HEADER_IDENTITY", matchCount: ids.length };

        const details = links.filter(
          ({ link, url }) =>
            /(?:^|\/)(?:transaction-details|order-details|orderTracking)(?:\/|$)/i.test(
              inspectedPath(url),
            ) ||
            /^view order details$/i.test(normalize(link.textContent)) ||
            claimsBill(url),
        );
        if (
          details.length !== 1 ||
          !header.contains(details[0].link) ||
          !current(details[0].link)
        )
          return {
            predicate: "BILL_DETAILS_OWNERSHIP",
            matchCount: details.length,
          };
        const transaction = details[0].url;
        if (
          !safe(transaction) ||
          transaction.pathname !== "/pay/transaction-details"
        )
          return { predicate: "BILL_TRANSACTION_ROUTE" };
        const query = [...transaction.searchParams.keys()];
        if (
          query.filter((key) =>
            ["orderid", "ordernumber"].includes(keyName(key)),
          ).length !== 1 ||
          transaction.searchParams.get("orderId") !== orderId
        )
          return { predicate: "BILL_TRANSACTION_IDENTITY" };
        if (
          query.filter(typeKey).length !== 1 ||
          transaction.searchParams.get("useCase") !== billType
        )
          return { predicate: "BILL_TRANSACTION_TYPE" };
        const ingress = query.filter((key) => keyName(key) === "ingress");
        if (
          ingress.length &&
          (ingress.length !== 1 ||
            transaction.searchParams.get("ingress") !== "HFC_ORDER_HISTORY")
        )
          return { predicate: "BILL_TRANSACTION_INGRESS" };

        if (
          pay.length !== 1 ||
          !current(pay[0]) ||
          actionLabel(pay[0]) !== payLabel ||
          (!pay[0].matches("input") &&
            visibleLabel(pay[0]) !== payLabel &&
            (normalize(pay[0].textContent) !== "" ||
              pay[0].getAttribute("aria-label") !== payLabel)) ||
          (pay[0].hasAttribute("href") && !safe(url(pay[0])))
        )
          return { predicate: "BILL_PAY_ACTION", matchCount: pay.length };

        const titles = Array.from(root.querySelectorAll(titleSelector));
        const title = titles[0];
        if (titles.length > 1)
          return {
            predicate: "BILL_ADDITIONAL_MERCHANDISE",
            matchCount: titles.length,
          };
        if (
          !title ||
          header.contains(title) ||
          !current(title) ||
          rendered(title) !== "Credit Card Bill" ||
          visibleLabel(title) !== "Credit Card Bill"
        )
          return { predicate: "BILL_PRODUCT_TITLE", matchCount: titles.length };

        // A linked image for the same product is part of the same item. Scan
        // the entire card for other item roles and product links, including hidden ones.
        const titleLink = catalogue.find(
          ({ link }) => title.contains(link) || link.contains(title),
        );
        const otherLinks = catalogue.filter((link) => link !== titleLink);
        if (
          otherLinks.length > 1 ||
          otherLinks.some(
            ({ link, url, asin }) =>
              !owns(link) ||
              !safe(url) ||
              !link.querySelector("img") ||
              asin !== titleLink?.asin,
          ) ||
          root.querySelector(
            '[data-component="purchasedItems"],[data-component="itemImage"],[data-component="unitPrice"],[data-component="quantity"]',
          ) ||
          Array.from(root.querySelectorAll("[data-asin]")).some(
            (element) =>
              !owns(element) ||
              element.getAttribute("data-asin")?.toUpperCase() !==
                titleLink?.asin ||
              (!element.contains(title) &&
                !title.contains(element) &&
                !otherLinks.some(
                  ({ link }) =>
                    link.contains(element) || element.contains(link),
                )),
          ) ||
          links.some(({ url }) =>
            /(?:^|\/)(?:buyagain|add-to-cart)(?:\/|$)/i.test(
              inspectedPath(url),
            ),
          )
        )
          return { predicate: "BILL_ADDITIONAL_MERCHANDISE" };
        if (titleLink && (!owns(titleLink.link) || !safe(titleLink.url)))
          return { predicate: "BILL_PRODUCT_TITLE" };
        return "verified";
      },
      {
        orderId,
        cardSelector,
        asin: CREDIT_CARD_BILL_ASIN,
        billType: BILL_TYPE,
      },
      { timeout: 3000 },
    )
    .catch((error: unknown): never => {
      throw unverifiedCreditCardBill(error);
    });
  const parsed = classification.safeParse(result);
  if (!parsed.success) throw unverifiedCreditCardBill();
  if (typeof parsed.data !== "string")
    throw attachDiscoveryDiagnostic(unverifiedCreditCardBill(), {
      phase: "card",
      ...parsed.data,
    });
  return parsed.data === "verified";
}
