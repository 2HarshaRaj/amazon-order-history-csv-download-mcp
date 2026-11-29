/// <reference lib="dom" />
import type { Locator } from "playwright";

export type WalletCardClassification =
  | "not-observed"
  | "unverified"
  | "funding-only"
  | "unavailable";

/** Owner-confirmed list-card structure only. No detail failure authorizes a skip. */
export async function classifyWalletFundingCard(
  card: Locator,
  cardText: string,
  orderId: string,
  cardSelector: string,
  orderDate?: string,
): Promise<WalletCardClassification> {
  if (
    !cardText.includes("Amazon Pay Wallet") ||
    !cardText.includes("Money added")
  )
    return "not-observed";
  if (cardText.length > 50000) return "unavailable";
  const dateText =
    orderDate &&
    new Date(orderDate + "T00:00:00Z").toLocaleDateString("en-GB", {
      timeZone: "UTC",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
  try {
    const verified = await card.evaluate(
      (root, { expected, ownerSelector, dateText }) => {
        const nodes = [root, ...Array.from(root.querySelectorAll("*"))];
        const view = root.ownerDocument.defaultView;
        if (!view || nodes.length > 1000) return -1;
        const raw = (el: Element): string =>
          (el.textContent ?? "").replace(/\s+/g, " ").trim();
        if (/\b(?:cancelled|canceled|refund(?:ed)?)\b/i.test(raw(root)))
          return false;
        const current = (el: Element): boolean => {
          for (let node: Element | null = el; node; node = node.parentElement) {
            const style = view.getComputedStyle(node);
            if (
              node.hasAttribute("hidden") ||
              node.getAttribute("aria-hidden") === "true" ||
              ["S", "DEL", "STRIKE"].includes(node.tagName) ||
              style.display === "none" ||
              ["hidden", "collapse"].includes(style.visibility) ||
              style.opacity === "0" ||
              style.textDecorationLine.includes("line-through")
            )
              return false;
          }
          return el.getClientRects().length > 0;
        };
        const owned = (el: Element): boolean =>
          el.closest(ownerSelector) === root;
        // Raw matches include stale/hidden duplicates; they cannot supply or obscure proof.
        const headings = nodes.filter(
          (el) => el.tagName === "H3" && raw(el) === "Amazon Pay Wallet",
        );
        const statuses = nodes.filter(
          (el) => el.tagName === "SPAN" && raw(el) === "Money added",
        );
        if (headings.length !== 1 || statuses.length !== 1) return false;
        const heading = headings[0],
          status = statuses[0];
        if (![heading, status].every((el) => current(el) && owned(el)))
          return false;
        const thirdParent = (el: Element): Element | null =>
          el.parentElement?.parentElement?.parentElement ?? null;
        const block = thirdParent(heading);
        if (
          !block ||
          block === root ||
          block.tagName !== "DIV" ||
          thirdParent(status) !== block ||
          !root.contains(block) ||
          !owned(block) ||
          !current(block)
        )
          return false;
        const headingRow = heading.closest(".a-row"),
          statusRow = status.closest(".a-row");
        if (
          !headingRow ||
          !statusRow ||
          headingRow === statusRow ||
          !block.contains(headingRow) ||
          !block.contains(statusRow) ||
          headingRow.contains(statusRow) ||
          statusRow.contains(headingRow)
        )
          return false;
        if (
          block.closest(
            '[data-component="paymentSummary"], [data-component="viewPaymentPlanSummaryWidget"], [role="dialog"]',
          )
        )
          return false;
        if (
          nodes.some(
            (el) =>
              el.hasAttribute("data-order-id") &&
              el.getAttribute("data-order-id") !== expected,
          )
        )
          return false;
        const identityText = nodes
          .flatMap((el) =>
            Array.from(el.childNodes)
              .filter((node) => node.nodeType === 3)
              .map((node) => node.textContent ?? ""),
          )
          .join(" ");
        const ids =
          identityText.match(
            /\b(?:\d{3}-\d{7}-\d{7}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/gi,
          ) ?? [];
        if (ids.length !== 1 || ids[0] !== expected) return false;
        if (
          root.querySelector(
            '[data-component="purchasedItems"], [data-component="itemTitle"], [data-component="unitPrice"], [data-component="quantity"]',
          )
        )
          return false;
        const links = Array.from(
          root.querySelectorAll('a[href*="/dp/"], a[href*="/gp/product/"]'),
        );
        if (
          links.length !== 2 ||
          block.querySelectorAll("a").length !== 2 ||
          !links.every((el) => block.contains(el) && owned(el) && current(el))
        )
          return false;
        const amazonUrl = (el: Element): URL | undefined => {
          try {
            const url = new URL(
              el.getAttribute("href") ?? "",
              root.ownerDocument.URL,
            );
            if (
              url.protocol === "https:" &&
              ["www.amazon.in", "amazon.in"].includes(url.hostname) &&
              !url.port &&
              !url.username &&
              !url.password &&
              !url.hash
            )
              return url;
          } catch {
            // Malformed or unsupported links cannot establish proof.
          }
          return undefined;
        };
        const asin = (el: Element): string | undefined => {
          const url = amazonUrl(el);
          return url && /^\/dp\/([A-Z0-9]{10})(?:\/|$)/.exec(url.pathname)?.[1];
        };
        const linkAsin = asin(links[0]);
        if (!linkAsin || asin(links[1]) !== linkAsin) return false;
        const images = Array.from(root.querySelectorAll("img"));
        if (
          images.length !== 1 ||
          !current(images[0]) ||
          !owned(images[0]) ||
          !block.contains(images[0])
        )
          return false;
        const imageLink = links.find((el) => el.contains(images[0]));
        const titleLink = links.find((el) => el !== imageLink);
        if (
          !imageLink ||
          !titleLink ||
          raw(imageLink) ||
          raw(titleLink) !== "Amazon Pay Wallet" ||
          titleLink.querySelector("img")
        )
          return false;
        const imageAsin = /\b[A-Z0-9]{10}\b/.exec(
          images[0].getAttribute("alt") ?? "",
        )?.[0];
        if (imageAsin && imageAsin !== linkAsin) return false;
        // No other text/control/financial/quantity evidence may hide inside the content block.
        const allowed = new Set([heading, status, imageLink, titleLink]);
        const uncovered = (el: Element): string =>
          allowed.has(el)
            ? ""
            : Array.from(el.childNodes)
                .map((node) =>
                  node.nodeType === 3
                    ? (node.textContent ?? "")
                    : node.nodeType === 1
                      ? uncovered(node as Element)
                      : "",
                )
                .join(" ")
                .trim();
        if (
          uncovered(block) ||
          block.querySelector("button, input, select, textarea")
        )
          return false;
        if (
          Array.from(block.querySelectorAll("*")).some(
            (el) => !current(el) && (raw(el) || el.tagName === "IMG"),
          )
        )
          return false;
        // Merchandise/payment context outside the recognized block is uncertain.
        const headers =
          '.order-header, .order-info, [data-component="orderHeader"]';
        // Code is not card content. Exclude only non-rendered SCRIPT/STYLE
        // source, recursively: filtering the source nodes alone leaves their
        // text in every enclosing layout wrapper. Hidden ordinary text remains.
        const code = (el: Element): boolean =>
          ["SCRIPT", "STYLE"].includes(el.tagName) &&
          view.getComputedStyle(el).display === "none" &&
          el.getClientRects().length === 0;
        const omitted = new Set<Element>();
        const outsideText = (el: Element): string =>
          code(el) || omitted.has(el)
            ? ""
            : Array.from(el.childNodes)
                .map((node) =>
                  node.nodeType === 3
                    ? (node.textContent ?? "")
                    : node.nodeType === 1
                      ? outsideText(node as Element)
                      : "",
                )
                .join(" ")
                .replace(/\s+/g, " ")
                .trim();
        const children = (el: Element): Element[] =>
          Array.from(el.children).filter((child) => !code(child));
        const noDirectText = (el: Element): boolean =>
          !Array.from(el.childNodes).some(
            (node) => node.nodeType === 3 && node.textContent?.trim(),
          );
        const widgets = nodes.filter((el) =>
          el.classList.contains("yo-collapsible-actions"),
        );
        if (widgets.length) {
          if (widgets.length !== 1) return false;
          const widget = widgets[0],
            stack = widget.parentElement;
          const sidebar = stack?.parentElement,
            frame = block.parentElement;
          if (
            !stack ||
            !sidebar ||
            !frame ||
            frame.tagName !== "DIV" ||
            !frame.classList.contains("a-fixed-right-grid-inner") ||
            frame.children.length !== 2 ||
            frame.children[0] !== block ||
            frame.children[1] !== sidebar ||
            sidebar.tagName !== "DIV" ||
            !sidebar.classList.contains("a-fixed-right-grid-col") ||
            !sidebar.classList.contains("a-col-right") ||
            sidebar.closest(headers) ||
            stack.tagName !== "DIV" ||
            !stack.classList.contains("a-button-stack") ||
            children(sidebar).length !== 1 ||
            children(sidebar)[0] !== stack ||
            children(stack).length !== 1 ||
            children(stack)[0] !== widget ||
            widget.tagName !== "DIV" ||
            !widget.classList.contains("yo-collapsible-actions--expanded") ||
            ![frame, sidebar, stack, widget].every(
              (el) => owned(el) && current(el) && noDirectText(el),
            ) ||
            block.contains(widget) ||
            sidebar.contains(block)
          )
            return false;
          const [list, toggle] = children(widget);
          if (
            children(widget).length !== 2 ||
            !list ||
            !toggle ||
            list.tagName !== "UL" ||
            !list.classList.contains("yo-collapsible-actions__list") ||
            list.getAttribute("role") !== "list" ||
            toggle.tagName !== "DIV" ||
            !toggle.classList.contains("yo-collapsible-actions__toggle") ||
            view.getComputedStyle(toggle).display !== "none" ||
            toggle.children.length !== 1 ||
            !noDirectText(toggle)
          )
            return false;
          const expander = toggle.children[0];
          const [pane, anchor] = Array.from(expander.children);
          if (
            expander.tagName !== "DIV" ||
            !expander.classList.contains("yo-collapsible-actions__expander") ||
            expander.children.length !== 2 ||
            !noDirectText(expander) ||
            !pane ||
            !anchor ||
            pane.tagName !== "DIV" ||
            !pane.classList.contains("a-expander-content") ||
            pane.getAttribute("aria-expanded") !== "false" ||
            view.getComputedStyle(pane).display !== "none" ||
            pane.children.length ||
            raw(pane) ||
            anchor.tagName !== "A" ||
            anchor.getAttribute("href") !== "javascript:void(0)" ||
            anchor.getAttribute("data-action") !== "a-expander-toggle" ||
            anchor.children.length !== 2 ||
            !noDirectText(anchor)
          )
            return false;
          const [icon, prompt] = Array.from(anchor.children);
          if (
            icon.tagName !== "I" ||
            !icon.classList.contains("a-icon-extender-expand") ||
            icon.children.length ||
            raw(icon) ||
            prompt.tagName !== "SPAN" ||
            !prompt.classList.contains("a-expander-prompt") ||
            prompt.children.length ||
            raw(prompt) !== "More options" ||
            [widget, ...Array.from(widget.querySelectorAll("*"))].some(
              (el) => !owned(el),
            )
          )
            return false;

          if (list.children.length || raw(list)) {
            // Both observed funding cards use the same, single shipment action.
            // The button is incidental and needs independent wallet-route proof.
            const oneChild = (
              parent: Element,
              selector: string,
            ): Element | undefined => {
              const child = parent.children[0];
              return parent.children.length === 1 &&
                noDirectText(parent) &&
                child.matches(selector) &&
                owned(child) &&
                current(child)
                ? child
                : undefined;
            };
            const entry = oneChild(list, "li");
            const button = entry && oneChild(entry, "span.a-button");
            const inner = button && oneChild(button, "span.a-button-inner");
            const action =
              inner && oneChild(inner, 'a.a-button-text[role="button"]');
            const route = (
              link: Element,
              pathname: string,
              keys: string[],
            ): URLSearchParams | undefined => {
              const url = amazonUrl(link);
              if (!url || url.pathname !== pathname) return undefined;
              const query = url.searchParams;
              if (
                query.get("orderId") === expected &&
                [...query.keys()].length === keys.length &&
                keys.every(
                  (key) =>
                    query.getAll(key).length === 1 &&
                    /^[\x21-\x7e]{1,512}$/.test(query.get(key) ?? ""),
                )
              )
                return query;
              return undefined;
            };
            if (
              !action ||
              !list.matches("ul.yohtmlc-shipment-level-connections") ||
              !current(list) ||
              action.children.length ||
              raw(action) !== "Return or replace items" ||
              !route(action, "/spr/returns/cart", ["orderId", "ref"]) ||
              root.querySelector(ownerSelector) ||
              root.querySelector(
                '[data-component="paymentSummary"], [data-component="viewPaymentPlanSummaryWidget"], [role="dialog"]',
              ) ||
              imageLink.children.length !== 1 ||
              imageLink.children[0] !== images[0] ||
              images[0].getAttribute("alt") !== "Amazon Pay Wallet" ||
              titleLink.children.length ||
              !titleLink.parentElement?.matches(".yohtmlc-product-title")
            )
              return false;

            const single = (selector: string): Element | undefined => {
              const found = root.querySelectorAll(selector);
              return found.length === 1 && owned(found[0]) && current(found[0])
                ? found[0]
                : undefined;
            };
            const primary = single(".delivery-box__primary-text");
            if (
              !primary ||
              oneChild(heading, "span.delivery-box__primary-text") !==
                primary ||
              raw(primary) !== "Amazon Pay Wallet" ||
              !heading.parentElement?.matches(
                ".yohtmlc-shipment-status-primaryText",
              ) ||
              single(".delivery-box__secondary-text") !== status ||
              !status.parentElement?.matches(
                ".yohtmlc-shipment-status-secondaryText",
              )
            )
              return false;

            const header = single(headers);
            const identity = single(".yohtmlc-order-id");
            const [idLabel, idValue] = Array.from(identity?.children ?? []);
            const allText = outsideText(root);
            const headerText = header ? outsideText(header) : "";
            const placed = nodes.filter(
              (el) => !el.children.length && raw(el) === "Order placed",
            );
            const dateLabel = placed[0];
            const dateGroup = dateLabel?.closest(
              "li.order-header__header-list-item",
            );
            const [labelRow, dateRow] = Array.from(dateGroup?.children ?? []);
            const date = dateRow && oneChild(dateRow, "span");
            if (
              !header ||
              header.contains(block) ||
              !identity ||
              !header.contains(identity) ||
              !noDirectText(identity) ||
              identity.children.length !== 2 ||
              ![idLabel, idValue].every(
                (el) =>
                  el.matches("span") &&
                  !el.children.length &&
                  owned(el) &&
                  current(el),
              ) ||
              raw(idLabel) !== "Order #" ||
              raw(idValue) !== expected ||
              /\b(?:qty|quantity|unit price|item total|line total)\b/i.test(
                headerText,
              ) ||
              (headerText.match(/₹|\bINR\b/gi)?.length ?? 0) > 1 ||
              allText.match(/\bOrder\s+#/gi)?.length !== 1 ||
              allText.match(/\bOrder placed\b/gi)?.length !== 1 ||
              placed.length !== 1 ||
              !dateGroup ||
              !header.contains(dateGroup) ||
              dateGroup.children.length !== 2 ||
              !noDirectText(dateGroup) ||
              !labelRow.matches("div.a-row") ||
              !dateRow.matches("div.a-row") ||
              oneChild(labelRow, "span") !== dateLabel ||
              !date ||
              date.children.length ||
              !dateText ||
              raw(date).replace(/^0(?=\d )/, "") !== dateText
            )
              return false;

            const detailsLinks = nodes.filter(
              (el) => el.matches("a") && raw(el) === "View order details",
            );
            const details = detailsLinks[0];
            const connections = single("li.yohtmlc-order-level-connections");
            if (
              detailsLinks.length !== 1 ||
              !connections ||
              !header.contains(connections) ||
              details.parentElement !== connections ||
              details.children.length ||
              !current(details)
            )
              return false;
            const walletRoute = route(details, "/pay/transaction-details", [
              "ingress",
              "useCase",
              "orderId",
              "marketplaceId",
              "orderDetails",
              "idempotencyId",
              "ref",
            ]);
            if (
              walletRoute?.get("ingress") !== "WALLET_ORDER_HISTORY" ||
              walletRoute.get("useCase") !== "wallet_add_money"
            )
              return false;

            // The invoice popover is the only other observed header link.
            const invoiceLinks = Array.from(
              header.querySelectorAll("a"),
            ).filter((link) => link !== details);
            const invoice = invoiceLinks[0];
            if (
              invoiceLinks.length > 1 ||
              (invoice &&
                (!connections.contains(invoice) ||
                  !owned(invoice) ||
                  !current(invoice) ||
                  raw(invoice) !== "Invoice" ||
                  !route(invoice, "/your-orders/invoice/popover", [
                    "orderId",
                    "relatedRequestId",
                    "ref_",
                  ])))
            )
              return false;
            const recognizedLinks = new Set([
              imageLink,
              titleLink,
              action,
              anchor,
              details,
              invoice,
            ]);
            if (
              nodes.some(
                (el) =>
                  (el.matches("a") && !recognizedLinks.has(el)) ||
                  (el !== action &&
                    el.matches(
                      'button, input, select, textarea, form, [role="button"], [formaction]',
                    )) ||
                  (el !== anchor &&
                    Array.from(el.attributes).some((attribute) =>
                      /^on/i.test(attribute.name),
                    )),
              )
            )
              return false;
          }
          omitted.add(widget);
        }
        if (
          nodes.some(
            (el) =>
              !block.contains(el) &&
              !el.contains(block) &&
              !el.closest(headers) &&
              !Array.from(omitted).some((scope) => scope.contains(el)) &&
              outsideText(el) &&
              outsideText(el) !== expected &&
              outsideText(el) !== `Order # ${expected}`,
          )
        )
          return false;
        return true;
      },
      { expected: orderId, ownerSelector: cardSelector, dateText },
      { timeout: 1500 },
    );
    return verified === true
      ? "funding-only"
      : verified === false
        ? "unverified"
        : "unavailable";
  } catch {
    // No raw exceptions, URLs or DOM facts cross into diagnostics.
    return "unavailable";
  }
}
