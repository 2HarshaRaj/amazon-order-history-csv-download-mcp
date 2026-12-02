/// <reference lib="dom" />
import type { Locator } from "playwright";
import { z } from "zod/v4";
import { CREDIT_CARD_BILL_WIDGET_FINGERPRINT } from "./credit-card-bill-widget-fingerprint";
import { DiagnosticError } from "./failure-diagnostics";
import { attachDiscoveryDiagnostic, discoveryDiagnosticSchema } from "./resilient-discovery-diagnostics";

// Public catalogue identity for the observed presentation. The independent
// transaction type must also be present on the owned details action.
export const CREDIT_CARD_BILL_ASIN = "B07X6GNBNT";
const BILL_TYPE = "hfc_credit_card";
const rejection = discoveryDiagnosticSchema.pick({
  predicate: true, matchCount: true, ownedScriptCount: true,
  unownedScriptBytes: true, unownedScriptInCardShell: true,
});
const classification = z.union([z.enum(["none", "verified"]), rejection]);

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
      async (
        root,
        { orderId, cardSelector, asin, billType, widgetFingerprint },
      ): Promise<"none" | "verified" | z.infer<typeof rejection>> => {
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
          (text ?? "").replace(/[\s\u200b\ufeff]+/g, " ").trim();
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
          !detailLink.parentElement?.matches(
            "li.yohtmlc-order-level-connections",
          ) ||
          typeLinks.length !== 1 ||
          typeLinks[0] !== detailLink
        )
          return { predicate: "BILL_OWNED_ACTIONS" };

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
          return { predicate: "BILL_TRANSACTION_OR_PAYMENT_ROUTE" };
        // Only the exact type and identity establish proof. The remaining
        // observed parameters are scoped metadata, never returned.
        const query = [...transaction.searchParams];
        const metadata = [
          "marketplaceId",
          "ingress",
          "idempotencyId",
          "useCase",
          "ref",
          "orderId",
        ];
        if (
          transaction.searchParams.get("orderId") !== orderId ||
          transaction.searchParams.get("useCase") !== billType ||
          transaction.searchParams.get("ingress") !== "HFC_ORDER_HISTORY" ||
          query.length !== metadata.length ||
          metadata.some(
            (key) => transaction.searchParams.getAll(key).length !== 1,
          ) ||
          query.some(([, value]) => !/^[\x21-\x7e]{1,512}$/.test(value))
        )
          return { predicate: "BILL_TRANSACTION_QUERY", matchCount: query.length };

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
          return { predicate: "BILL_BODY_OWNERSHIP" };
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
          return { predicate: "BILL_CATALOGUE_BINDING", matchCount: catalogue.length };

        const item = title.closest(".a-fixed-left-grid-col.a-col-right");
        const titleSlot = title.closest(".yohtmlc-product-title");
        const descriptionRow = titleSlot?.parentElement?.nextElementSibling;
        const descriptor = descriptionRow?.firstElementChild;
        const photo = image.querySelector("img");
        const photoColumn = image.closest(".a-fixed-left-grid-col.a-col-left");
        const amazonMedia = (value: string | null): boolean => {
          if (!value || value.length > 1000) return false;
          try {
            const source = new URL(value, root.ownerDocument.URL);
            return (
              source.protocol === "https:" &&
              /^(?:m\.media-amazon\.com|images-[a-z]+\.ssl-images-amazon\.com|ssl-images-amazon\.com)$/.test(
                source.hostname,
              ) &&
              !source.port &&
              !source.username &&
              !source.password &&
              !source.search &&
              !source.hash
            );
          } catch {
            return false;
          }
        };
        if (
          !item ||
          !descriptor?.matches("div") ||
          !descriptionRow?.matches("div.a-row.a-spacing-top-mini") ||
          descriptionRow.parentElement !== item ||
          descriptionRow.childElementCount !== 1 ||
          !current(descriptor) ||
          !/^[A-Z][a-z]{3} \*{4} [0-9]{4} - Credit Card$/.test(
            rendered(descriptor),
          ) ||
          !photoColumn ||
          photoColumn.parentElement !== item.parentElement ||
          !photoColumn.parentElement?.matches(".a-fixed-left-grid-inner") ||
          !photo ||
          photo.getAttribute("alt") !== "hfc-product-image" ||
          !amazonMedia(photo.getAttribute("src")) ||
          !amazonMedia(photo.getAttribute("data-a-hires")) ||
          image.getAttribute("tabindex") !== "-1" ||
          title.getAttribute("aria-hidden") !== "false"
        )
          return { predicate: "BILL_DESCRIPTOR_OR_IMAGE" };

        // Recognize the only text-bearing header rows by their observed
        // ownership and roles. The shared list code separately binds the date.
        const readHeaderField = (
          selector: string,
          label: string,
        ): [Element, Element] | undefined => {
          const fields = header.querySelectorAll(selector);
          const field = fields[0];
          const name = field?.children[0]?.firstElementChild;
          const value = field?.children[1]?.firstElementChild;
          if (
            fields.length === 1 &&
            field.childElementCount === 2 &&
            name?.matches("span.a-color-secondary.a-text-caps") &&
            value?.matches("span.a-size-base.a-color-secondary") &&
            current(name) &&
            current(value) &&
            raw(name) === label
          )
            return [name, value];
          return undefined;
        };
        const date = readHeaderField(
          ".a-column.a-span3 > li[role=presentation]",
          "Order placed",
        );
        const total = readHeaderField(
          ".a-column.a-span9 > li[role=presentation]",
          "Total",
        );
        const idFields = header.querySelectorAll(".yohtmlc-order-id");
        const idLabel = idFields[0]?.children[0];
        const idValue = idFields[0]?.children[1];
        if (
          !date ||
          !/^(?:0?[1-9]|[12]\d|3[01]) (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{4}$/.test(
            rendered(date[1]),
          ) ||
          !total ||
          !/^₹\s*(?:\d+|\d{1,3}(?:,\d{2})*,\d{3}|\d{1,3}(?:,\d{3})+)\.\d{2}$/.test(
            rendered(total[1]),
          ) ||
          idFields.length !== 1 ||
          idFields[0].childElementCount !== 2 ||
          !idLabel?.matches("span.a-color-secondary.a-text-caps") ||
          raw(idLabel) !== "Order #" ||
          !idValue?.matches("span.a-color-secondary") ||
          rendered(idValue) !== orderId ||
          !current(idLabel) ||
          !current(idValue)
        )
          return { predicate: "BILL_HEADER_FIELDS" };

        const stack = payLink.closest(".a-button-stack.a-spacing-mini");
        const widget = payLink.closest(".yo-collapsible-actions");
        const actionList = payLink.closest("ul.yo-collapsible-actions__list");
        const expander = widget?.querySelector(
          ".yo-collapsible-actions__expander",
        );
        const expanderLink = expander?.children[1];
        const panel = expander?.children[0];
        const icon = expanderLink?.children[0];
        const prompt = expanderLink?.children[1];
        const toggle = expander?.parentElement;
        if (
          !stack ||
          !widget ||
          widget.parentElement !== stack ||
          !actionList ||
          actionList.parentElement !== widget ||
          actionList.childElementCount !== 1 ||
          !actionList.firstElementChild?.matches("li") ||
          !body.contains(stack) ||
          !toggle?.matches("div.yo-collapsible-actions__toggle") ||
          toggle.parentElement !== widget ||
          toggle.childElementCount !== 1 ||
          (toggle as HTMLElement).style.display !== "none" ||
          !expander ||
          expander.childElementCount !== 2 ||
          expander.getAttribute("aria-live") !== "polite" ||
          !panel?.matches("div.a-expander-content.a-expander-extend-content") ||
          (panel.childNodes.length !== 0 &&
            (panel.childElementCount !== 0 || raw(panel) !== "")) ||
          panel.getAttribute("aria-expanded") !== "false" ||
          (panel as HTMLElement).style.display !== "none" ||
          !expanderLink?.matches(
            "a.a-expander-header.a-declarative.a-expander-extend-header[href]",
          ) ||
          expanderLink.childElementCount !== 2 ||
          current(expanderLink) ||
          !/^javascript:(?:void\(\s*0\s*\))?;?\s*$/i.test(
            expanderLink.getAttribute("href") ?? "",
          ) ||
          expanderLink.getAttribute("data-action") !== "a-expander-toggle" ||
          !icon?.matches("i.a-icon.a-icon-extender-expand") ||
          icon.childElementCount !== 0 ||
          !prompt?.matches("span.a-expander-prompt") ||
          raw(prompt) !== "More options"
        )
          return { predicate: "BILL_WIDGET_CONTROLS" };
        let toggleData: unknown;
        try {
          toggleData = JSON.parse(
            expanderLink.getAttribute("data-a-expander-toggle") ?? "",
          );
        } catch {
          return { predicate: "BILL_WIDGET_TOGGLE_JSON" };
        }
        if (
          !toggleData ||
          typeof toggleData !== "object" ||
          !("allowLinkDefault" in toggleData) ||
          toggleData.allowLinkDefault !== true ||
          !("expand_prompt" in toggleData) ||
          toggleData.expand_prompt !== "More options" ||
          !("collapse_prompt" in toggleData) ||
          toggleData.collapse_prompt !== "See less" ||
          Object.keys(toggleData).length !== 3
        )
          return { predicate: "BILL_WIDGET_TOGGLE_FIELDS" };

        // Account for the widget's non-rendered stylesheet and script
        // without running or returning either payload.
        const styles = root.querySelectorAll("style");
        const scripts = root.querySelectorAll("script");
        const style = styles[0];
        const script = scripts[0];
        if (styles.length !== 1)
          return { predicate: "BILL_WIDGET_STYLE_COUNT", matchCount: styles.length };
        if (scripts.length !== 1) {
          const unowned = Array.from(scripts).filter((el) => el.parentElement !== stack);
          const extra = unowned.length === 1 ? unowned[0] : undefined;
          const source = extra?.textContent;
          return {
            predicate: "BILL_WIDGET_SCRIPT_COUNT", matchCount: scripts.length,
            ownedScriptCount: scripts.length - unowned.length,
            unownedScriptBytes: source != null && source.length <= 400000
              ? Math.min(new TextEncoder().encode(source).byteLength, 400000) : undefined,
            unownedScriptInCardShell: extra?.parentElement?.matches("div.a-box-group.a-spacing-base"),
          };
        }
        if (style.parentElement !== stack)
          return { predicate: "BILL_WIDGET_STYLE_OWNERSHIP" };
        if (script.parentElement !== stack)
          return { predicate: "BILL_WIDGET_SCRIPT_OWNERSHIP", ownedScriptCount: 0 };
        if (script.attributes.length)
          return { predicate: "BILL_WIDGET_SCRIPT_ATTRIBUTES", matchCount: script.attributes.length };
        if (
          style.attributes.length ||
          (style.textContent ?? "").replace(/\s/g, "").replace(/;}/g, "}") !==
            ".yo-collapsible-actions__list>li:nth-child(n+4){display:none}" +
              ".yo-collapsible-actions--expanded.yo-collapsible-actions__list>li:nth-child(n+4){display:list-item}"
        )
          return { predicate: "BILL_WIDGET_STYLE_CONTENT" };
        const source = script.textContent;
        if (source === null || source.length > widgetFingerprint.byteLength)
          return { predicate: "BILL_WIDGET_SCRIPT_LENGTH" };
        // Hash the complete DOM text, including whitespace and comments.
        const scriptBytes = new TextEncoder().encode(source);
        if (scriptBytes.byteLength !== widgetFingerprint.byteLength)
          return { predicate: "BILL_WIDGET_SCRIPT_LENGTH" };

        const textFields = new Set([
          ...date,
          ...total,
          idLabel,
          idValue,
          detailLink,
          title,
          descriptor,
          payLink,
          prompt,
          style,
          script,
        ]);
        const ownedControls = new Set([
          detailLink,
          image,
          title,
          payLink,
          expanderLink,
        ]);
        const scanned = [root, ...nodes];
        const layoutTags = new Set([
          "div",
          "span",
          "ul",
          "li",
          "h3",
          "h5",
          "a",
          "img",
          "i",
          "style",
          "script",
        ]);
        const commonAttributes = new Set([
          "class",
          "style",
          "role",
          "data-csa-c-id",
          "data-csa-c-type",
          "data-csa-c-content-id",
          "data-csa-c-slot-id",
          "data-csa-c-item-id",
          "data-csa-c-item-type",
          "data-csa-c-pos",
          "data-csa-op-log-render",
        ]);
        const nodeAttributes = new Map<Element, string[]>([
          [detailLink, ["href"]],
          [image, ["href", "tabindex"]],
          [photo, ["src", "data-a-hires", "alt"]],
          [title, ["href", "aria-hidden"]],
          [payLink, ["href", "id", "role"]],
          [expanderLink, ["href", "data-action", "data-a-expander-toggle"]],
          [expander, ["aria-live"]],
          [panel, ["aria-expanded"]],
          [idValue, ["dir"]],
        ]);
        const button = payLink.closest("span.a-button");
        if (button) nodeAttributes.set(button, ["id"]);
        for (const element of scanned) {
          if (
            element.closest(cardSelector) !== root ||
            element.shadowRoot ||
            (element !== root && !layoutTags.has(element.localName)) ||
            (element.localName === "img" && element !== photo) ||
            (element.matches("i,.a-icon") && element !== icon) ||
            (element.matches(
              "a,[tabindex],button,input,select,textarea,summary,form,[role=button],[role=link]",
            ) &&
              !ownedControls.has(element)) ||
            element
              .getAttributeNames()
              .some(
                (name) =>
                  !commonAttributes.has(name) &&
                  !nodeAttributes.get(element)?.includes(name),
              ) ||
            (element.hasAttribute("role") &&
              !(
                element === payLink ||
                element.matches(
                  'ul[role="list"],ul[role="presentation"],li[role="presentation"]',
                )
              ))
          )
            return { predicate: "BILL_UNACCOUNTED_ELEMENT" };
          const css = getComputedStyle(element);
          if (
            css.backgroundImage !== "none" ||
            (css.maskImage && css.maskImage !== "none")
          )
            return { predicate: "BILL_UNACCOUNTED_IMAGE_STYLE" };
          const texts = Array.from(element.childNodes).filter(
            (node) =>
              node.nodeType === Node.TEXT_NODE && Boolean(norm(node.nodeValue)),
          );
          const expectedText = textFields.has(element);
          if (
            texts.length !== (expectedText ? 1 : 0) ||
            (expectedText && element.childElementCount !== 0) ||
            (texts.length &&
              element !== prompt &&
              element !== style &&
              element !== script &&
              !current(element)) ||
            Array.from(element.childNodes).some(
              (node) => node.nodeType === Node.COMMENT_NODE,
            )
          )
            return { predicate: "BILL_UNACCOUNTED_TEXT" };
        }
        const hash = await crypto.subtle.digest("SHA-256", scriptBytes);
        const digest = Array.from(new Uint8Array(hash), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        return digest === widgetFingerprint.sha256 ? "verified" : { predicate: "BILL_WIDGET_SCRIPT_DIGEST" };
      },
      {
        orderId,
        cardSelector,
        asin: CREDIT_CARD_BILL_ASIN,
        billType: BILL_TYPE,
        widgetFingerprint: CREDIT_CARD_BILL_WIDGET_FINGERPRINT,
      },
      { timeout: 3000 },
    )
    .catch((): never => {
      throw unverifiedCreditCardBill();
    });
  const parsed = classification.safeParse(result);
  if (!parsed.success) throw unverifiedCreditCardBill();
  if (typeof parsed.data !== "string")
    throw attachDiscoveryDiagnostic(unverifiedCreditCardBill(), {
      phase: "card", ...parsed.data,
    });
  return parsed.data === "verified";
}
