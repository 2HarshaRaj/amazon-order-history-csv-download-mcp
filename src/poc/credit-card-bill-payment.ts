/// <reference lib="dom" />
import type { Locator } from "playwright";
import { z } from "zod/v4";
import { DiagnosticError } from "./failure-diagnostics";

// Public catalogue identity for the observed presentation. The independent
// transaction type must also be present on the owned details action.
export const CREDIT_CARD_BILL_ASIN = "B07X6GNBNT";
const BILL_TYPE = "hfc_credit_card";
const classification = z.enum(["none", "invalid", "verified"]);

export function unverifiedCreditCardBill(): DiagnosticError {
  return new DiagnosticError(
    "list",
    "LIST_CREDIT_CARD_BILL_UNVERIFIED",
    "Credit-card bill payment card could not be independently verified.",
  );
}

/** Inspect owned links as evidence only. This classifier performs no navigation. */
export async function verifyCreditCardBillPaymentCard(
  card: Locator,
  orderId: string | undefined,
  cardSelector: string,
): Promise<boolean> {
  const result = await card
    .evaluate(
      (root, { orderId, cardSelector, asin, billType }) => {
        const url = (el: Element): URL | undefined => {
          try {
            const href = el.getAttribute("href");
            return href && href.length <= 2500
              ? new URL(href, root.ownerDocument.URL)
              : undefined;
          } catch {
            return undefined;
          }
        };
        const norm = (text: string | null): string =>
          (text ?? "").replace(/\s+/g, " ").trim();
        const raw = (el: Element): string => norm(el.textContent);
        const rendered = (el: Element): string =>
          norm((el as HTMLElement).innerText);
        const labelled = (el: Element, pattern: RegExp): boolean =>
          [
            raw(el),
            norm(el.getAttribute("aria-label")),
            norm(el.getAttribute("value")),
          ].some((label) => pattern.test(label));
        const controls =
          "a,button,input[type=button],input[type=submit],[role=button]";
        const payLabel = /^Pay Bill Again$/i;
        const billLabel = /^Credit Card Bill$/i;
        const detailsLabel = /^View order details$/i;
        const typeKey = /^use[-_]?case$/i;
        const nodes = Array.from(root.querySelectorAll("*"));
        const links = nodes.filter((el) => el.matches("a[href]"));
        const actions = nodes.filter((el) => el.matches(controls));
        const actionLabels = (pattern: RegExp): Element[] =>
          actions.filter(
            (el) =>
              labelled(el, pattern) &&
              !Array.from(el.querySelectorAll(controls)).some((child) =>
                labelled(child, pattern),
              ),
          );
        const titles = nodes.filter(
          (el) =>
            billLabel.test(raw(el)) &&
            !Array.from(el.children).some((child) =>
              billLabel.test(raw(child)),
            ),
        );
        const pay = actionLabels(payLabel);
        const linkUrls = new Map(links.map((link) => [link, url(link)]));
        const typeLinks = links.filter((link) =>
          [...(linkUrls.get(link)?.searchParams ?? [])].some(
            ([key, value]) =>
              typeKey.test(key) && value.toLowerCase() === billType,
          ),
        );
        const serviceCatalogue = new RegExp(
          "/(?:dp|gp/product)/" + asin + "(?:/|$)",
          "i",
        );
        const dashboardPrefix = (u: URL | undefined): boolean =>
          Boolean(u && u.pathname.startsWith("/apay/dashboardpage/"));
        const payCandidate = pay.some(
          (el) =>
            !el.closest(".yohtmlc-product-title") &&
            (!el.matches("a") ||
              el.matches("[role=button]") ||
              dashboardPrefix(linkUrls.get(el)) ||
              titles.length > 0),
        );
        if (
          !typeLinks.length &&
          !links.some((link) =>
            serviceCatalogue.test(linkUrls.get(link)?.pathname ?? ""),
          ) &&
          !payCandidate
        )
          return "none";

        const current = (el: Element): boolean => {
          if (el.closest(cardSelector) !== root) return false;
          for (let node: Element | null = el; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (
              node.matches("[hidden],[inert],s,del,strike,template,noscript") ||
              node.getAttribute("aria-hidden") === "true" ||
              style.display === "none" ||
              ["hidden", "collapse"].includes(style.visibility) ||
              style.opacity === "0" ||
              style.textDecorationLine.includes("line-through")
            )
              return false;
          }
          return el.getClientRects().length > 0;
        };
        const safe = (u: URL | undefined): u is URL =>
          Boolean(
            u &&
            u.protocol === "https:" &&
            ["amazon.in", "www.amazon.in"].includes(u.hostname) &&
            u.origin === root.ownerDocument.location.origin &&
            !u.username &&
            !u.password &&
            !u.port &&
            !u.hash,
          );
        const publicRefOnly = (u: URL): boolean =>
          u.searchParams.getAll("ref").length <= 1 &&
          [...u.searchParams].every(
            ([key, value]) =>
              key === "ref" && /^[A-Za-z0-9_-]{1,160}$/.test(value),
          );
        const headers = root.querySelectorAll(
          '.order-header,.order-info,[data-component="orderHeader"]',
        );
        const header = headers[0];
        const details = actionLabels(detailsLabel);
        const detailLink = details[0];
        const payLink = pay[0];
        const title = titles[0]?.closest("a[href]");
        if (
          nodes.length > 1500 ||
          links.length > 30 ||
          !orderId ||
          !/^\d{3}-\d{7}-\d{7}$/.test(orderId) ||
          headers.length !== 1 ||
          !header.matches(".order-header") ||
          !current(header) ||
          titles.length !== 1 ||
          !title ||
          !current(titles[0]) ||
          raw(title) !== "Credit Card Bill" ||
          rendered(title) !== "Credit Card Bill" ||
          !title.closest(".yohtmlc-product-title") ||
          pay.length !== 1 ||
          !payLink.matches('a[href][role="button"]:not([onclick])') ||
          raw(payLink) !== "Pay Bill Again" ||
          rendered(payLink) !== "Pay Bill Again" ||
          !current(payLink) ||
          details.length !== 1 ||
          !detailLink.matches("a[href]:not([onclick])") ||
          raw(detailLink) !== "View order details" ||
          rendered(detailLink) !== "View order details" ||
          !current(detailLink) ||
          !header.contains(detailLink) ||
          typeLinks.length !== 1 ||
          typeLinks[0] !== detailLink
        )
          return "invalid";

        const transaction = linkUrls.get(detailLink);
        const payment = linkUrls.get(payLink);
        if (
          !safe(transaction) ||
          transaction.pathname !== "/pay/transaction-details" ||
          !safe(payment) ||
          !/^\/apay\/dashboardpage\/[a-z]+-[a-z]+$/.test(payment.pathname) ||
          payment.pathname.split("/")[3].length !== 11 ||
          !publicRefOnly(payment)
        )
          return "invalid";
        // Only the exact type and identity establish proof. Other observed
        // transaction metadata stays opaque and cannot override either binding.
        const query = [...transaction.searchParams];
        const orderKeys = query.filter(([key]) => /^order[-_]?id$/i.test(key));
        const typeKeys = query.filter(([key]) => typeKey.test(key));
        if (
          orderKeys.length !== 1 ||
          orderKeys[0][0] !== "orderId" ||
          orderKeys[0][1] !== orderId ||
          typeKeys.length !== 1 ||
          typeKeys[0][0] !== "useCase" ||
          typeKeys[0][1] !== billType ||
          query.length > 6 ||
          new Set(query.map(([key]) => key.toLowerCase())).size !==
            query.length ||
          query.some(
            ([key, value]) =>
              !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key) ||
              !/^[\x21-\x7e]{1,512}$/.test(value) ||
              /(?:redirect|returnUrl|target|destination|actionUrl|transactionType|paymentType|billType)/i.test(
                key,
              ) ||
              /^(?:url|link|endpoint|type|orderType|productType|businessType|flow|scenario)$/i.test(
                key.replaceAll("_", ""),
              ),
          )
        )
          return "invalid";

        let body: Element | null = title;
        while (body && !body.contains(payLink)) body = body.parentElement;
        if (
          !body ||
          !body.matches(".a-fixed-right-grid-inner") ||
          !current(body) ||
          body.contains(header) ||
          header.contains(body) ||
          !body.contains(title.closest(".yohtmlc-product-title"))
        )
          return "invalid";
        const catalogue = links.filter((link) =>
          /\/(?:dp|gp\/product)\//i.test(linkUrls.get(link)?.pathname ?? ""),
        );
        const images = catalogue.filter((link) => link.querySelector("img"));
        const image = images[0];
        if (
          catalogue.length !== 2 ||
          !catalogue.includes(title) ||
          images.length !== 1 ||
          image === title ||
          !body.contains(image) ||
          !current(image) ||
          image.querySelectorAll("img").length !== 1 ||
          !current(image.querySelector("img") as Element) ||
          !catalogue.every((link) => {
            const product = linkUrls.get(link);
            return (
              safe(product) &&
              product.pathname === "/dp/" + asin &&
              publicRefOnly(product)
            );
          })
        )
          return "invalid";

        const decoration = (el: Element): boolean =>
          el.closest(cardSelector) === root &&
          !current(el) &&
          el.matches(
            "a.a-expander-header.a-declarative[href]:not([role]):not([onclick])",
          ) &&
          /^javascript:(?:void\(\s*0\s*\))?;?\s*$/i.test(
            el.getAttribute("href") ?? "",
          ) &&
          !el.querySelector("img");
        if (
          actions.some(
            (el) =>
              body.contains(el) &&
              el !== title &&
              el !== image &&
              el !== payLink &&
              !decoration(el),
          ) ||
          actions.filter(decoration).length > 1 ||
          body.querySelector("form,select,textarea") ||
          nodes.some((el) =>
            el.matches(
              "[data-component=purchasedItems],[data-component=itemTitle],[data-component=unitPrice]," +
                "[data-component=quantity],.od-item-view-qty",
            ),
          ) ||
          actionLabels(
            /^(?:(?:Buy(?: it)? again)|(?:Track (?:package|shipment))|(?:(?:Get|View|Download) )?Invoice|Return or replace items|Cancel order)$/i,
          ).length ||
          nodes.some(
            (el) =>
              el.matches("h1,h2,h3,h4,h5,h6,[role=heading]") &&
              /^(?:Amazon Pay Wallet|Money added|(?:Order )?cancel(?:led|ed)|Booking successful|Trip completed)$/i.test(
                raw(el),
              ),
          ) ||
          nodes.some((el) =>
            /^(?:Bill paid|Paid successfully|Payment (?:successful|completed|pending|failed|refunded|cancelled|canceled))$/i.test(
              raw(el),
            ),
          ) ||
          links.some((link) => {
            const href = linkUrls.get(link);
            return (
              (link !== payLink && dashboardPrefix(href)) ||
              Boolean(
                href &&
                /(?:^|\/)(?:invoice|buyagain|buy-again|orderTracking|ship-track|flights)(?:\/|$)/i.test(
                  href.pathname,
                ),
              )
            );
          })
        )
          return "invalid";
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
    .catch((): never => {
      throw unverifiedCreditCardBill();
    });
  const parsed = classification.safeParse(result);
  if (!parsed.success || parsed.data === "invalid")
    throw unverifiedCreditCardBill();
  return parsed.data === "verified";
}
