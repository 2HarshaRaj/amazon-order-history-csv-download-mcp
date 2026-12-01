import { CREDIT_CARD_BILL_ASIN } from "../../src/poc/credit-card-bill-payment";

// Invented markup and identities. The public catalogue constant and fixed service
// type are the only service values copied from the production classifier.
export function creditCardBillCard(id: string, date: string): string {
  return (
    '<section class="order-card"><div class="order-header">' +
    "<div>Order placed " +
    date +
    "</div><div>Order # <span>" +
    id +
    "</span></div>" +
    '<div>Total ₹42.00</div><a class="details" href="/pay/transaction-details?orderId=' +
    id +
    "&amp;useCase=hfc_credit_card&amp;ingress=HFC_ORDER_HISTORY&amp;marketplaceId=synthetic" +
    '&amp;idempotencyId=fictional&amp;ref=fake_ref">View order details</a></div>' +
    '<div class="a-fixed-right-grid-inner">' +
    '<a class="bill-image" href="/dp/' +
    CREDIT_CARD_BILL_ASIN +
    '"><img alt="Invented service image" width="16" height="16" ' +
    'src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="></a>' +
    '<div class="yohtmlc-product-title"><a href="/dp/' +
    CREDIT_CARD_BILL_ASIN +
    '?ref=fake_ref">Credit Card Bill</a></div>' +
    '<a class="pay" href="/apay/dashboardpage/sample-link?ref=fake_ref" role="button">Pay Bill Again</a>' +
    '<a class="a-expander-header a-declarative" hidden href="javascript:void(0)">Invented decoration</a>' +
    "</div></section>"
  );
}
