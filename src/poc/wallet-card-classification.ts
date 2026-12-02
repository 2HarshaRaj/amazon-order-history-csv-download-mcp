/// <reference lib="dom" />
import type { Locator } from "playwright";

export type WalletCardClassification =
  | "not-observed"
  | "unverified"
  | "funding-only"
  | "unavailable";

// Public Amazon.in catalogue entry shared by the observed added and failed cards.
const WALLET_ASIN = "B01LTHND2O";
const WALLET_TITLE = "Amazon Pay Wallet";

/** Verify the owning list card before selecting merchandise, irrespective of payment outcome. */
export async function classifyWalletFundingCard(
  card: Locator,
  cardText: string,
  orderId: string,
  cardSelector: string,
  orderDate?: string,
): Promise<WalletCardClassification> {
  if (!cardText.includes(WALLET_TITLE)) return "not-observed";
  if (cardText.length > 50000) return "unavailable";
  if (!orderDate) return "unverified";
  const date = new Date(orderDate + "T00:00:00Z");
  const dateText = date.toLocaleDateString("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  try {
    const verified = await card.evaluate(
      (
        root,
        { expected, ownerSelector, dateText, walletAsin, walletTitle },
      ) => {
        const nodes = [root, ...Array.from(root.querySelectorAll("*"))];
        if (nodes.length > 1000) return null;
        const normalize = (text: string): string =>
          text.replace(/\s+/g, " ").trim();
        const owned = (el: Element): boolean =>
          el.closest(ownerSelector) === root;
        const current = (el: Element): boolean => {
          for (let node: Element | null = el; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (
              node.matches(
                '[hidden], [aria-hidden="true"], [inert], s, del, strike',
              ) ||
              style.display === "none" ||
              ["hidden", "collapse"].includes(style.visibility) ||
              style.opacity === "0" ||
              style.textDecorationLine.includes("line-through")
            )
              return false;
          }
          return el.getClientRects().length > 0;
        };

        const headers = nodes.filter((el) =>
          el.matches(
            '.order-header, .order-info, [data-component="orderHeader"]',
          ),
        );
        if (headers.length !== 1 || !owned(headers[0]) || !current(headers[0]))
          return false;
        const header = normalize((headers[0] as HTMLElement).innerText);
        const idPattern =
          /\b(?:[A-Z0-9]{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/gi;
        const content = nodes
          .filter((el) => !el.closest("script, style, template"))
          .flatMap((el) =>
            Array.from(el.childNodes)
              .filter((node) => node.nodeType === 3)
              .map((node) => node.textContent ?? ""),
          )
          .join(" ");
        const ids = content.match(idPattern) ?? [];
        const [day, month, year] = dateText.toLowerCase().split(" ");
        const placed = header.toLowerCase().split("order placed ");
        if (
          (header.match(idPattern) ?? [])[0] !== expected ||
          ids.length !== 1 ||
          ids[0] !== expected ||
          (content.match(/\border\s*(?:#|id\b|number\b)/gi) ?? []).length > 1 ||
          placed.length !== 2 ||
          (content.match(/\border placed\b/gi) ?? []).length !== 1 ||
          !new RegExp(
            `^(?:0?${day} ${month} ${year}|${month} 0?${day},? ${year})\\b`,
          ).test(placed[1]) ||
          nodes.some(
            (el) =>
              el.hasAttribute("data-order-id") &&
              (!owned(el) || el.getAttribute("data-order-id") !== expected),
          )
        )
          return false;

        // Any independent merchandise evidence, including hidden item rows, blocks removal.
        if (
          root.querySelector(
            '[data-component="purchasedItems"], [data-component="itemTitle"], [data-component="unitPrice"], [data-component="quantity"]',
          ) ||
          nodes.some((el) => {
            const asin = el.getAttribute("data-asin");
            return !!asin && (!owned(el) || asin !== walletAsin);
          }) ||
          /\b(?:qty|quantity|unit price|item total|line total)\s*[:\d]/i.test(
            content,
          )
        )
          return false;

        const keyName = (key: string): string =>
          key.toLowerCase().replace(/[-_]/g, "");
        const inspectedPath = (path: string): string => {
          try {
            return decodeURIComponent(path);
          } catch {
            return path;
          }
        };
        const productPath = /\/(?:dp|gp\/product|gp\/aw\/d)\/([^/]+)/i;
        let titles = 0;
        let serviceRoutes = 0;
        for (const link of Array.from(root.querySelectorAll("a[href]"))) {
          const href = link.getAttribute("href") ?? "";
          const title = normalize(link.textContent ?? "");
          let url: URL;
          try {
            url = new URL(href, root.ownerDocument.URL);
          } catch {
            if (title === walletTitle || productPath.test(inspectedPath(href)))
              return false;
            continue;
          }
          const amazon =
            url.protocol === "https:" &&
            ["www.amazon.in", "amazon.in"].includes(url.hostname) &&
            !url.username &&
            !url.password &&
            !url.port;
          const path = inspectedPath(url.pathname);
          const keys = [...url.searchParams.keys()].map(keyName);
          const orderIds = [...url.searchParams].filter(([key]) =>
            ["orderid", "ordernumber"].includes(keyName(key)),
          );
          if (
            orderIds.length &&
            (!amazon || orderIds.length !== 1 || orderIds[0][1] !== expected)
          )
            return false;
          if (path.toLowerCase() === "/pay/transaction-details") {
            serviceRoutes++;
            if (
              url.pathname !== "/pay/transaction-details" ||
              !owned(link) ||
              !current(link) ||
              url.searchParams.get("orderId") !== expected ||
              keys.filter((key) => key === "ingress").length !== 1 ||
              url.searchParams.get("ingress") !== "WALLET_ORDER_HISTORY" ||
              keys.filter((key) =>
                ["usecase", "transactiontype", "paymenttype", "type"].includes(
                  key,
                ),
              ).length !== 1 ||
              url.searchParams.get("useCase") !== "wallet_add_money"
            )
              return false;
          }
          const product = productPath.exec(path);
          if (!product) {
            if (title === walletTitle) return false;
            continue;
          }
          if (
            !amazon ||
            !owned(link) ||
            product[1].toUpperCase() !== walletAsin
          )
            return false;
          if (
            Array.from(link.querySelectorAll("img[alt]")).some((image) => {
              const imageAsin = /\b[A-Z0-9]{10}\b/.exec(
                image.getAttribute("alt") ?? "",
              )?.[0];
              return imageAsin && imageAsin !== walletAsin;
            })
          )
            return false;
          if (title) {
            if (
              title !== walletTitle ||
              !current(link) ||
              normalize((link as HTMLElement).innerText) !== walletTitle ||
              link.closest(
                '[data-component="paymentSummary"], [data-component="viewPaymentPlanSummaryWidget"], [role="dialog"]',
              )
            )
              return false;
            titles++;
          }
        }
        return (
          titles === 1 &&
          serviceRoutes <= 1 &&
          Array.from(root.querySelectorAll(".yohtmlc-product-title")).every(
            (el) =>
              owned(el) &&
              normalize(el.textContent ?? "") === walletTitle &&
              !!el.querySelector("a[href]"),
          )
        );
      },
      {
        expected: orderId,
        ownerSelector: cardSelector,
        dateText,
        walletAsin: WALLET_ASIN,
        walletTitle: WALLET_TITLE,
      },
      { timeout: 1500 },
    );
    return verified === true
      ? "funding-only"
      : verified === false
        ? "unverified"
        : "unavailable";
  } catch {
    return "unavailable";
  }
}
