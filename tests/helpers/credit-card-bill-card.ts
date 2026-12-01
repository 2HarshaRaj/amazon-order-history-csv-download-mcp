import { CREDIT_CARD_BILL_ASIN } from "../../src/poc/credit-card-bill-payment";

// Independently authored widget markup. Its classes and empty collapsed state
// represent the observed roles. Every identity, amount and asset path is invented.
const widgetStyle =
  ".yo-collapsible-actions__list > li:nth-child(n+4) { display: none; }" +
  ".yo-collapsible-actions--expanded .yo-collapsible-actions__list > li:nth-child(n+4) { display: list-item; }";
const widgetScript = [
  "(function (placeholder) {",
  '  var sampleItems = placeholder.querySelectorAll(".yo-collapsible-actions__list > li");',
  '  var sampleToggle = placeholder.querySelector(".yo-collapsible-actions__toggle");',
  "  if (sampleToggle && sampleItems.length < 4) {",
  '    sampleToggle.parentElement.classList.add("yo-collapsible-actions--expanded");',
  '    sampleToggle.style.display = "none";',
  "  }",
  "  var sampleLink = placeholder.querySelector('.yo-collapsible-actions__expander a[data-action=\"a-expander-toggle\"]');",
  '  if (sampleLink) sampleLink.addEventListener("click", function () {',
  '    sampleToggle.parentElement.classList.toggle("yo-collapsible-actions--expanded");',
  "  });",
  "})(document.currentScript.parentElement);",
].join("\n");

export const billFixtureImage =
  "https://m.media-amazon.com/images/I/synthetic-bill.jpg";
export const billFixturePixel = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
  "base64",
);

export function creditCardBillCard(id: string, date: string): string {
  const catalogue = "/dp/" + CREDIT_CARD_BILL_ASIN;
  const field = (column: string, label: string, value: string): string =>
    '<div class="a-column ' +
    column +
    '"><li role="presentation">' +
    '<div class="a-row a-size-mini"><span class="a-color-secondary a-text-caps">' +
    label +
    "</span></div>" +
    '<div class="a-row"><span class="a-size-base a-color-secondary">' +
    value +
    "</span></div>" +
    "</li></div>";
  return (
    '<section class="order-card"><div class="order-header">' +
    field("a-span3", "Order placed", date) +
    field("a-span9", "Total", "₹42.00") +
    '<div class="yohtmlc-order-id"><span class="a-color-secondary a-text-caps">Order #</span>' +
    '<span class="a-color-secondary" dir="ltr">' +
    id +
    "</span></div>" +
    '<li class="yohtmlc-order-level-connections" role="presentation"><a class="details" href="/pay/transaction-details?orderId=' +
    id +
    "&amp;useCase=hfc_credit_card&amp;ingress=HFC_ORDER_HISTORY&amp;marketplaceId=synthetic" +
    '&amp;idempotencyId=fictional&amp;ref=fake_ref">View order details</a></li></div>' +
    '<div class="a-fixed-right-grid-inner">' +
    '<div class="a-fixed-left-grid-inner">' +
    '<div class="a-fixed-left-grid-col a-col-left"><a class="bill-image" tabindex="-1" href="' +
    catalogue +
    '"><img alt="hfc-product-image" src="' +
    billFixtureImage +
    '"' +
    ' data-a-hires="https://m.media-amazon.com/images/I/synthetic-bill-hires.jpg"></a></div>' +
    '<div class="a-fixed-left-grid-col a-col-right"><div class="a-row">' +
    '<div class="yohtmlc-product-title"><a href="' +
    catalogue +
    '?ref=fake_ref" aria-hidden="false">Credit Card Bill</a></div></div>' +
    '<div class="a-row a-spacing-top-mini"><div>Demo **** 0000 - Credit Card</div></div></div></div>' +
    '<div class="a-button-stack a-spacing-mini"><style>' +
    widgetStyle +
    "</style>" +
    '<div class="yo-collapsible-actions"><ul class="yo-collapsible-actions__list" role="list">' +
    '<li><span class="a-button"><span class="a-button-inner">' +
    '<a class="pay" href="/apay/dashboardpage/sample-link?ref=fake_ref" role="button">Pay Bill Again</a>' +
    '</span></span></li></ul><div class="yo-collapsible-actions__toggle" style="display:none">' +
    '<div class="yo-collapsible-actions__expander" aria-live="polite">' +
    '<div class="a-expander-content a-expander-extend-content" aria-expanded="false" style="display:none"></div>' +
    '<a class="a-expander-header a-declarative a-expander-extend-header" href="javascript:void(0)" ' +
    'data-action="a-expander-toggle" data-a-expander-toggle=\'{"allowLinkDefault":true,"expand_prompt":"More options","collapse_prompt":"See less"}\'>' +
    '<i class="a-icon a-icon-extender-expand"></i><span class="a-expander-prompt">More options</span>' +
    "</a></div></div></div><script>" +
    widgetScript +
    "</script></div></div></section>"
  );
}
