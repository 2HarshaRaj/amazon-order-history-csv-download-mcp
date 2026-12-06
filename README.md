# Amazon Order History CSV Download MCP

[![GitHub Actions](https://github.com/marcusquinn/amazon-order-history-csv-download-mcp/workflows/Code%20Quality/badge.svg)](https://github.com/marcusquinn/amazon-order-history-csv-download-mcp/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Version](https://img.shields.io/badge/Version-0.4.3-blue)](https://github.com/marcusquinn/amazon-order-history-csv-download-mcp/releases)
[![MCP](https://img.shields.io/badge/MCP-Compatible-green.svg)](https://modelcontextprotocol.io)
[![AGENTS.md](https://img.shields.io/badge/AGENTS.md-Compliant-blue.svg)](https://agents.md/)

MCP (Model Context Protocol) server for downloading Amazon order history as CSV files.
Supports orders, items, shipments, and transactions export across 16 Amazon regional sites.

## Features

- **4 Export Types**: Orders summary, item details, shipment tracking, payment transactions
- **16 Amazon Regions**: US, UK, Canada, Germany, France, Spain, Italy, and more
- **Browser Automation**: Uses Playwright for reliable data extraction
- **AI Assistant Integration**: Works with Claude, GPT, and other MCP-compatible assistants
- **Flexible Date Ranges**: Export by year, date range, or recent months

## Quick Start

### Installation

Install the MCP server globally from npm, then install Chromium for Playwright:

```bash
npm install --global amz-order-history-csv-mcp
npx playwright install chromium
```

You can also run the server without a global installation:

```bash
npx --yes playwright install chromium
npx --yes amz-order-history-csv-mcp
```

Node.js 20 or newer is required.

For source development, clone the repository and build it locally:

```bash
git clone https://github.com/marcusquinn/amazon-order-history-csv-download-mcp.git
cd amazon-order-history-csv-download-mcp
npm ci
npm run build
npx playwright install chromium
```

### Configuration

Add to your MCP client configuration (e.g., Claude Desktop):

```json
{
  "mcpServers": {
    "amazon-orders": {
      "command": "npx",
      "args": ["--yes", "amz-order-history-csv-mcp"]
    }
  }
}
```

Source checkouts can instead use `node` with the absolute path to
`dist/index.js`.

### Usage

Once configured, you can ask your AI assistant:

- "Download my Amazon orders from 2024 as CSV"
- "Export all items I purchased on Amazon UK this year"
- "Get shipment tracking for my recent Amazon orders"
- "Export my Amazon payment transactions for tax purposes"
- "What's my Amazon gift card balance?"
- "Show me all my Amazon transactions from last month"

### Hardened Amazon.in local JSON export (POC)

The hardened proof-of-concept can write a bounded Amazon.in/INR export for a
local consumer. In Windows PowerShell, use `npm.cmd` rather than `npm` (the
PowerShell execution policy on some machines blocks the `npm.ps1` shim):

```powershell
npm.cmd run export:poc -- --start-date 2026-09-01 --end-date 2026-09-11 --max-orders 20 --output "$env:LOCALAPPDATA\AmazonOrderExport\amazon-orders.json"
```

Both dates and an absolute output path are required. Dates must be valid
`YYYY-MM-DD` calendar dates, the start must not follow the end, and
`--max-orders` defaults to 20 with a hard limit of 50. The output path must be
outside this repository; normally choose a user configuration, temporary, or
data directory. Missing parent directories are created.

The command launches visible (headful) Chromium using the existing dedicated
profile at `~/.amazon-order-history-poc/browser-data`. Cookies remain in that
local profile and are never included in the export. Sign in and complete any
OTP prompt manually in that window. If authentication is missing or expires,
the command stops without writing an export; finish signing in in the visible
window and rerun it. The command intentionally logs only bounded progress,
counts, and sanitized errors—not order or item payloads.

The UTF-8 JSON contains `metadata` (`windowStart`, `windowEnd`, and the actual
`pagesScanned`) plus an `orders` array. Each raw Amazon OrderID remains a
separate order with its date, numeric INR total, Amazon.in detail URL,
extraction timestamp, and item lines. Each item contains a deterministic
zero-based `lineIndex`, optional/empty ASIN, product name, numeric quantity,
numeric unit and line totals (subject to the two constrained null-money cases
documented below), `INR`, and its safe extraction source. The export
fails closed before file creation if a required fact is absent or invalid.

For conventional priced orders, `orderTotal` comes only from an explicit, visible `Grand Total`
INR label/value pair in the already visited Order Details page's unique
`#od-subtotals` summary. The final HTTPS Amazon.in detail URL must identify the
requested order, and any explicit summary owner must match it. All eligible
Grand Total displays must agree. Missing, unreadable, hidden-only, or conflicting
detail evidence stops export with safe `DETAIL_TOTAL_*` diagnostics; an identity
mismatch uses `DETAIL_ORDER_MISMATCH`. Generic `Total`, subtotals, invoice amounts,
item sums, and payment components cannot substitute for the detail Grand Total.

Amazon Now uses a separate adapter in `src/poc/amazon-now.ts`. The selected
order card supplies its actual HTTPS Amazon.in UFF/tracking details link; the
exporter does not construct a conventional details URL for it. A single bounded
click on the unique visible **View order details** control must open a unique,
visible **Order Details** dialog. Pre-existing sheets are rejected. Committed
UFF/tracking URLs must retain the exact selected Order ID. Before clicking, the
control must share a bounded source region with one independently displayed,
complete labeled tracking Order ID. The dialog must independently display the
full ID once too. Only one optional display-only ASCII `#` is normalized; digits,
hyphens and identity are never repaired. Missing, duplicate, hidden-only or
conflicting ownership stops the export before dispatch or extraction.

The alternate **View details** button has a separate, stricter path. It must be
the sole current details action, with no competing **View order details** action.
Its first labeled common ancestor must be a `DIV` within four parent steps,
at most 500 text characters and 80 elements, containing one exact independently
displayed selected ID and one `Order ID` label. Separate label/ID text nodes are
supported. Page-wide containers, nested order cards, conflicting identities,
hidden/historical source text and duplicate actions cannot authorize the click.
The same captured button and its ownership evidence are revalidated immediately
before one click; locator replacement cannot select another button. All committed
main-frame navigation URLs still undergo the existing allowlist/selected-ID
checks, including intermediate navigations when the final URL is valid.

Two different Amazon Order IDs can share one Amazon Now tracking interface.
Each original link discovered in **Your Orders** identifies its own order and may
open a different delivery tab automatically. Each separately listed ID remains
one JSON order with its own merchandise, bill and line indexes. The exporter
preserves the initial tab selection and never clicks another tab to force a
match. Delivery numbers, visual order and the tracking URL alone do not prove
which order is currently selected: the visible bounded summary ID, its unique
button, the entry/navigation identity and the opened dialog ID must all agree.
Other inactive panels and tracking previews never provide merchandise facts.
No combined delivery manifest, product links in the summary or parent-purchase
aggregation is required or supported.

For the alternate action, coverage is established inside that one verified
**Order Details** dialog. The existing bounded merchandise reader must own every
eligible product image/link, quantity and current price, with no incomplete
semantic item rows, overlapping owners, hidden merchandise or duplicate products.
One independently displayed, current declaration is required: `N item`, `N items`,
`N item in order` or `N items in order`, after whitespace normalization. The
anchored grammar captures only a canonical integer from 1 through 100; the
existing singular/plural behavior is retained. Missing, hidden, historical,
repeated (including mixed formats), malformed or ambiguously owned declarations
fail closed. Product names, tab labels, controls and tracking previews cannot
provide the independent count; unsupported suffixes never authorize extraction.
For the independently verified `in order` presentation, the declaration counts
**purchased units**. It must equal the sum of explicit purchased quantities, while
every distinct merchandise row remains present. Unqualified `N item(s)` still
requires both the validated line count and purchased-unit sum to agree. Neither
declaration supplies a missing quantity or authorizes omitted merchandise. The
ordinary quantity and single-line price-derivation paths retain their behavior.

The exact package descriptor `1 Pc` is supported only inside the existing owned,
current descriptor/period/explicit-purchased-unit structure. It supplies neither
a second product name nor a purchased quantity. Other spellings, hidden or
historical fragments, extra controls and ambiguous ownership remain rejected.

The case-sensitive package descriptor `1 Unit` is supported only as a current
`<p>` with exactly three child nodes: package text, a childless `<span>`
containing the literal period `.`, and a lowercase explicit purchased-unit text
declaration. Only the last text supplies quantity. Joined text, wrapped declarations,
other separators or package spellings, and duplicate/conflicting purchased
quantities remain rejected. The pure snapshot parser still rejects unproven
package fragments. Historical prices, source ownership, identity, bill checks
and the JSON contract retain their existing behavior.

### Verified Amazon Now line totals without a known unit price

A multi-line, selected-order purchase can contain a multi-unit row with one
unqualified current amount. That amount cannot establish a gross unit price.
The bounded reader in `src/poc/now-line-total.ts` may corroborate its gross **line
total** using the same selected order's separate HTML printable summary. It uses
the existing selected-order print URL, with an allowlisted final printable route,
exact Order ID in every committed URL and independent rendered Order # labels.
It never decodes a PDF or reads embedded application/session scripts.

The printable merchandise region must have the recognized Quantity/Total column
structure and complete current ownership of every product link, quantity and INR
amount. Every tracking row must match exactly one printable ASIN, purchased
quantity and line amount, with no missing, extra, duplicate, weighted, hidden,
historical or conflicting row. All rows are checked even when only one needs
the fallback. The original selected tracking dialog is read again after the
separate page closes; changing facts reject extraction. A missing or inaccessible
summary, ambiguous source, conflicting unit-price hint or disagreement fails
closed. Names remain the exact validated tracking names; an ASIN match supplies
cross-source product identity when the printable description differs.

The observed nested printable layout also owns a separate image column, empty
dividers and a status row per product. An image must match that printable product's
full name. A status row must be empty or contain only the exact separately labelled
`Refunded (N)` structure and one explicit negative INR amount: canonical positive
count no greater than purchased quantity, and positive refund magnitude no greater
than the original gross line. Hidden, incomplete, unsigned, duplicate, conflicting
or unknown statuses reject corroboration. This status is accounted for so it cannot
be mistaken for another merchandise row or the original Total. It never supplies
a unit price, changes purchased quantity, reduces the gross line, or creates an
export adjustment. Settlement/refund transaction extraction is outside this path.

Only a completely owned multi-unit row in the qualified purchased-unit-count
presentation, corroborated by this independent source, may export:

```json
{
  "unitPrice": null,
  "itemTotal": 13.01,
  "extractionSource": "amazon-now-verified-line-total-only"
}
```

This fictional amount illustrates that no division, averaging, zero substitution
or rounding allocation produces a unit price. `itemTotal` remains a nonnegative
numeric INR gross line amount, quantity remains a positive integer greater than
one, and order total remains independently sourced and numeric. The marker is
per item; ordinary rows retain their existing source and numeric unit price.
Internal selected-order/ASIN/quantity/paise proof is required again at JSON
validation and is never serialized. Items total, exact listed You pay agreement,
full coverage and one-paise order reconciliation still have to pass before atomic
publication. Confirmed unpriced cancellations retain their separate contract.

The ordinary `View order details` control can reach this same qualified layout.
Only an otherwise unsupported multi-row, multi-unit unqualified amount requests
a second read with the existing strict selected-dialog reader. It must obtain
the qualified purchased-unit declaration, pass every existing identity, ownership,
bill and coverage check, and preserve the initial owned merchandise and financial
facts before requesting printable corroboration. The strict dialog is revalidated
afterward and must satisfy the same selected-order count and financial guards.
No proof flags are synthesized. Existing known unit prices and the constrained
single-line derivation path retain their original behavior.

Consumer coordination is tracked in
[personal-automation-library Issue #242](https://github.com/2HarshaRaj/personal-automation-library/issues/242).
Consumers must explicitly accept this marker with null unit price and numeric
line total; the marker with a numeric unit price, or an unknown unit price without
the marker, is invalid. This change does not authorize synchronization or
deployment. The broader HTML snapshot library remains separate.

The selected dialog must have one independently recognized **Bill summary**,
**Items total** and effective **You pay**, with no hidden/conflicting identities
or financial evidence. Items total must agree with validated line totals within
the existing one-paise tolerance; merchandise plus supported signed adjustments
must reconcile independently. You pay must match the selected order's listed
INR total **exactly in integer paise**. A matching total alone is insufficient.
A second order's items or bill cannot supply missing facts. Duplicate selected
order IDs are rejected at JSON validation; different IDs are retained even when
their merchandise or amounts coincide. Any failure preserves prior complete JSON.

The selected-order bill guard collapses a composite ancestor match only when a
matching descendant contains its sole occurrence of that declaration label.
The unfiltered dialog must also contain exactly one occurrence of each required label,
counted with boundaries between DOM text nodes. Thus adjacent `You pay` and
`Inclusive of taxes` elements do not erase the label's trailing word boundary.
The original raw declaration candidates still authorize labels; the boundary scan
cannot invent a missing declaration. Composite collapse uses the same boundary count;
independent repeated text, including fragmented or hidden text in an ancestor,
cannot disappear. Visibility filtering and matching amounts never authorize
deduplication. Bill regions containing or enclosed by semantic merchandise/list
boundaries, product links or quantity signals fail closed. Every bill image/icon
must belong to the existing strictly bounded `Free for` handling-fee annotation;
unowned images and product identifiers are rejected, including hidden images.
The [bill ownership notes](docs/amazon-now-bill-ownership-diagnostic.md) explain
the correction and its limits. A visible strike-through bill comparison is permitted
only inside one independently label-bound row reached within five parent steps.
Each owning row may contain only one comparison; it never supplies the effective
amount, a discount or a refund. Hidden amounts/text, historical labels, unowned
comparisons, duplicate comparisons and unknown charges remain rejected.
The corrected implementation has synthetic offline coverage; successful extraction
of an owner account still requires separate authorized live validation.

The alternate `View details` path additionally supports one narrowly recognized
**Out of Stock Items** region, separate from fulfilled rows and the bill. Its
entire current boundary must contain only a heading, complete unpriced image/name/
package rows and the independently owned `Refund for these items initiated` notice
with its bounded icon and explanatory timing text. The observed unavailable package
form is `Pack of N, M Pcs`, a literal period and a separate explicit purchased-unit
count; all counts must be positive canonical safe integers. None supplies a price.
Priced, hidden, incomplete, duplicated or conflicting unavailable rows, controls,
product links, ambiguous status evidence and overlapping active identities reject
the region. Only proven unavailable merchandise is omitted. Fulfilled line and
unit counts, Items total, reconciliation and exact listed You pay agreement still
have to pass. No refund amount or settlement history is inferred. Other refund and
cancellation layouts remain unsupported.

Fictional offline fixtures exercise a shared interface whose two original links
automatically select separate seven-line and one-line orders, with independent
identities, counts and bills. Their markup is test evidence, not a claim about
live Amazon DOM. The owner-confirmed per-order model supersedes the earlier
combined-manifest assumption. Other unsupported presentations require separate
owner-local validation before acceptance is expanded.

For Now, the independent billed total is the unique effective INR **Bill summary
→ You pay** declaration, with internal provenance `amazon-now-you-pay`. Computed
line-through prices and hidden content are excluded. The adapter retains exact
visible product names, explicit `Qty:`/`Quantity:` or `N unit(s)` quantities and
current prices, with an empty ASIN when no valid associated identifier is
available. A supported package descriptor such as `500 g · 1 unit` supplies only
its explicit purchased-unit count; package size is never treated as quantity.
Adjacent rupee and numeric DOM nodes are paired only within their own parent.
Merchandise alone also supports visually rendered adjacent currency/number
elements beneath `aria-hidden="true"`. Both components must belong to exactly
one common bounded merchandise row with an independently visible quantity and
eligible image/product link. The same price view drives row discovery and field
extraction; values are never matched to products by position. Semantic item
boundaries cannot be crossed to borrow a price. Each hidden price field may contain
only the one price or an explicit `Unit price:`, `Item total:` or `Line total:`
field; unknown qualifiers, extra values and unowned currency evidence fail.
`hidden`, display/visibility/opacity hiding and historical strike-through remain
excluded. Identity, names, quantities, images, Bill summary and funding regions
retain their strict visibility/accessibility rules. Accessibility-hidden bills
or identities cannot supply missing required facts.

Anchored grammars are shared by quantity field extraction and snapshot parsing:
`Qty: N`, `Quantity: N`, `N unit(s)`, or a positive mass/volume measurement followed
by `·`, `•` or `|` and the explicit unit count. Supported measurement units remain
mg/g/kg/ml/l/litre(s)/liter(s). Only the final purchased-unit count supplies
quantity; zero/negative package measurements, range endpoints and unbounded
prefixes do not. Discovery retains malformed quantity signals so they fail
validation rather than disappearing.

Separately rendered package metadata is normalized only when a supported positive
mass/volume measurement, a literal ASCII period `.`, and an existing standalone
`N unit(s)`, `Qty: N` or `Quantity: N` declaration are three
adjacent fields sharing a parent inside one independently owned merchandise row.
Only whitespace may separate those siblings. The normalization keeps the final
purchased-unit declaration unchanged; package size never supplies quantity.
The row must then have exactly one original name before that quantity and its
independent price field(s) afterward. It rejects extra/misplaced metadata, unknown
separators, hidden or historical conflicting metadata and product/control evidence
inside the three fields. Product-name punctuation is preserved. Flat snapshot
fragments alone cannot prove this structure and are still rejected by the pure
parser; its name and quantity grammars are unchanged. Hiding or striking through
both metadata fields cannot make the row fall back to a bare purchased count.

The descriptor can also be a plain gram range, exactly `lower-upper g` with an
ASCII hyphen. Both endpoints use positive canonical decimal syntax and must be
strictly increasing when compared as decimal strings. The same adjacent literal
period and explicit purchased-unit proof applies. Weights never become quantities;
equal/decreasing ranges, alternate punctuation/units and unproven flat fragments
remain rejected.

The same bounded structure also supports exactly `Pack of N, M Tablets` as its
descriptor, using the fixed capitalization and ASCII comma after existing
whitespace normalization. Both `N` and `M` must be positive safe integers, with no
signs, decimals, leading zeros or exponent notation. Neither count supplies
purchased quantity; only the independent purchased-unit declaration does. Other
pack categories, punctuation, qualifiers and arbitrary retail descriptions are
unsupported. Hidden or historical pack evidence, including malformed/unsupported
`Pack` metadata, cannot disappear to permit a bare-count fallback. The invented
eight-item tablet fixture covers seven measurements plus this descriptor; the
23-item fixtures retain their existing presentations.

The same period-only sibling proof also supports exactly `Pack of N, M g Each`
within the existing 500-character field bound.
`N` is a positive canonical safe integer. `M` uses the existing positive decimal
measurement syntax: no signs, leading zeros, exponent notation or unit changes;
its numeric value must remain positive and below `Number.MAX_SAFE_INTEGER`
(underflow and overflow are rejected). Fixed `Pack of`, ASCII comma, lowercase
`g` and `Each` spelling are required after existing whitespace normalization.
Neither pack count nor per-piece weight supplies purchased quantity. Only the
separate explicit purchased-unit declaration does. The original name remains
unchanged, and only an adjacent literal ASCII period is accepted; middle dots
are not supported for this descriptor. Existing field-count, current visibility,
ownership, hidden/historical Pack rejection, independent price and reconciliation
checks apply. The invented ten-item fixture combines this descriptor with the
previously supported package forms and tests atomic failure preservation.

The same DOM-adjacent normalization also recognizes the case-sensitive piece
packaging descriptors `N Pcs (Approx. X–Y g)` and `N Pcs (X–Y g)`. `N` must be a
positive safe integer with canonical digit syntax. Both gram endpoints must be
positive decimals in strictly increasing order, compared exactly as decimal
strings. The range accepts only an ASCII hyphen `-` or en dash `–` (U+2013).
Only these piece descriptors additionally permit a separate literal middle dot
`·` (U+00B7); the existing ASCII period `.` remains valid. Other package types
retain their period-only split-field rule. No punctuation is ignored.

The descriptor, separator and separate purchased-unit declaration must remain
current, independently bounded adjacent siblings under the existing ownership
checks. Only the final purchased-unit declaration supplies quantity: neither
piece count nor weight endpoints do. Invalid ranges, unknown qualifiers/units,
extra names, duplicate/misplaced fields, nested product/control evidence and
hidden/struck-through piece metadata remain rejected. Names retain their exact
text. The invented five-item piece fixture includes both new descriptors alongside
mass/volume, tablet-pack and single-field approximate-weight regressions.

The additional exact, case-sensitive form is
`Approx. (lower-upper g) separator N unit(s)`. Its prefix includes the literal
ASCII period, its parentheses and range hyphen are ASCII, and its gram endpoints
must be positive decimal values in strictly increasing order. Endpoints are
compared exactly as decimal strings, never rounded or used as purchased counts.
Only the explicit final positive safe-integer `N` supplies quantity. The separator
is exactly one ASCII period `.` (U+002E), middle dot `·` (U+00B7), or bullet `•`
(U+2022), with optional surrounding whitespace. Pipes remain valid for standard
package descriptors but are not accepted for this approximate-weight form.
Other prefixes, units, range punctuation, doubled/unknown separators, missing
counts and non-increasing ranges remain unsupported. The entirely invented
23-item accessibility fixture now uses this approximate gram-range form for its
final row and separate package/period/count fields for the other 22 rows. All 23
products retain their original names, independently sourced prices and billed
total; the previous single-field presentations remain regression fixtures.

Bill values come from individual label-bound rows, including `Inclusive of taxes`
only as a subtitle of `You pay`; no flat sequence of unrelated tokens is paired.
The normal multi-unit path requires both labeled **Unit price** and **Item total**
or **Line total** declarations. One narrow exception supports exactly one current,
independently owned merchandise row, quantity greater than one and exactly one
unlabelled eligible current price. The DOM reader must supply an internal proof
that hidden/historical rows, quantities, names or conflicting financial evidence
have not disappeared. A single visible crossed-out amount is permitted only as
a comparison in the same bounded current-price field or exactly one independently
label-bound bill-row ancestor. Bill comparisons may have layout wrappers, but the
recognized row must be reached within five parent steps from the historical
amount. General membership in Bill summary is insufficient. The entire owning
row must contain exactly one historical comparison candidate, including across
separate wrappers; existing current bill facts remain independently validated.
Merchandise comparisons retain their immediate current-price-field requirement.
The historical value never enters calculations. Actual hiding, labelled historical prices
and extra comparison candidates cannot supply this proof. Existing validated,
visually rendered accessibility-hidden price pairs retain their treatment.

For that exception only, exactly one independent **Items total** and one **You pay**
must each equal the current line price **exactly in integer paise**. Other subtotal
declarations, duplicate/ambiguous charge kinds, unknown charges and any nonzero
fee/discount/promotion reject the exception, even if adjustments net to zero.
The three totals must use canonical positive INR notation, represent safe integer
paise and agree without the usual one-paise reconciliation tolerance. The line
paise must divide exactly by the positive safe-integer purchased count, producing
a positive whole-paise unit amount without rounding. `itemTotal` preserves the
source line total; `unitPrice` is **mathematically derived from that independently
verified line total**, not directly displayed by Amazon. The internal formatted
unit value is marked `Derived INR`; no public JSON field or provenance enum is
added. Multiple product lines, missing proof/totals, non-divisible totals and
ambiguous prices retain strict rejection. Quantity-one pricing and the normal
explicitly labelled multi-unit path retain their behavior.

Quantity declarations bind bounded merchandise rows with
product evidence. All remaining product links, images and current prices must
belong to those rows. Separately named delivery/status/payment regions and
explicitly presentational images do not become products; incomplete rows,
overlap, duplicates and unrecognized image/price ownership fail closed.
Heading-free delivery-time messages can own an isolated single icon without a
status role. This requires a complete delivered-duration message outside item/list
boundaries, with no product links, ASIN candidates or financial evidence in that
container. A separate minimal `div > [img, div]` decoration may contain two
text-only leaves: `Delivered in N minutes` and `Arrived at H:MM AM/PM` (a valid
12-hour clock time). The arrival leaf cannot include unrelated text, controls or
additional images; the recognizer does not climb through the shared merchandise
container to find an icon.

One icon-only dialog control may also be excluded, strictly as
`button > div > img` beside a single content `div` in a two-child `div` frame.
That sibling content must contain Bill summary and every quantity candidate.
Multiple matching controls, extra frame children/text, merchandise boundaries,
quantity declarations, product links, ASIN-like imagery, monetary evidence and
additional images disqualify the exclusion. Both new structures inspect hidden
and historical evidence too. Images in merchandise buttons still require their
normal merchandise owner. Other unowned images still fail closed.

Explicit handling/delivery/shipping fee rows count only their effective charge;
**Free** with a crossed-out fee contributes no adjustment. A handling-fee `Free for`
caption is accepted only in its own bounded caption/icon group; the row must
still declare a separate,
unambiguous effective **Free** or INR charge. The caption cannot replace a missing
charge or hide conflicting current values. Discounts/promotions remain separate
rows with explicit negative INR amounts. Included/qualified fees, bill refunds outside
the narrowly validated unavailable-item region, Now cancellations, unknown bill rows,
ambiguous prices and unsupported layouts
stop export. Separate funding sections never supply totals or adjustments.
Ordinary Now items use `amazon-now-order-details` provenance; only the independently
verified unknown-unit rows described above use `amazon-now-verified-line-total-only`.
Adjustments use `amazon-now-bill-summary`; the JSON field structure and one-paise reconciliation
contract are unchanged. Safe failures use existing identity/validation codes or
`NOW_EXTRACTION_FAILED`. Owner-local reports allowlist the distinct total source.

Now validation in this branch uses invented static and offline Chromium fixtures,
including two complete 23-item presentations and an additional invented component
fixture for heading-free status and explanatory fees. This does not establish
compatibility with every live Now layout. The isolated seventh September-order
check, full September 24-order/wallet regression and October five-order/34-item
regression remain separate owner-authorized live work. Production synchronization,
merge, deployment and scheduler re-enable each require separate owner approval.
The existing Amazon Orders catch-up task must remain **Disabled**.

Order-card header totals remain validated list observations, not authoritative
gross amounts. A syntactically valid list `Total` can differ from the detail
`Grand Total`; the reason for Amazon's display difference is not inferred.
The detail value is used and a bounded `LIST_DETAIL_TOTAL_DIFFER` event is retained
in owner-local failure diagnostics if export later fails, without adding fields
to exported JSON. Diagnostic reconciliation uses the detail gross as its expected
amount; selected-order evidence retains the original list observations. Missing,
invalid, or conflicting list headers still stop export with `LIST_TOTAL_*` reasons.
Duplicate same-order cards, including across scanned pages, must agree on their
date, status, and monetary facts (`LIST_DUPLICATE_CONFLICT`); later cards cannot
silently overwrite earlier observations.

**Verified Amazon Pay Wallet records are excluded before merchandise selection
(Issue #46).** An owning card must show an exact current product title
linked to the Amazon.in wallet catalogue entry and a unique matching order ID
and placed date. A declared wallet transaction link must agree with that
identity and identify the wallet add-money service. The failed card used the
same wallet catalogue entry and owning-card identity as the successful cards.
Product paths are decoded before checking the catalogue, including paths for
additional merchandise. Duplicate or conflicting order identity and transaction
type query aliases block exclusion.
The proof is independent of action controls and payment outcome. The classifier
reads the order list only.

Additional product entries or item facts, conflicting identities, and stale
or ambiguous proof block exclusion. Wallet wording in a product name or payment
summary cannot establish wallet-only ownership. Merchandise paid from wallet
balance follows the normal detail and Grand Total checks. A merchandise detail
failure stops extraction under the existing fatal policy.

`WALLET_FUNDING` describes verified wallet-only non-merchandise records across
payment outcomes. Strict exports omit these orders from merchandise JSON and
the merchandise date cutoff. Resilient v3 records the exclusion identity, date
and reason for in-window coverage. Exclusions consume no merchandise slots or
indexes. The existing unique ID, date, duplicate and header-total checks still
apply across pagination. `LIST_WALLET_FUNDING_EXCLUDED` carries the unique count
in private diagnostics. Unverified and unavailable observations remain selected
under the normal rules.

### Verified flight booking exclusions (Issues #26, #29)

Owner-local investigation confirmed that the conventional merchandise details URL
for a flight booking redirects with HTTP 302 to Amazon Pay's
`/pay/transaction-details`. That page has no normal merchandise summary.
`extractDetailOrderTotal` correctly rejects it with `DETAIL_ORDER_MISMATCH`;
its URL/identity checks remain unchanged. A redirect, failed extraction, numeric
order ID, price, travel keyword or absent item markup never authorizes a skip.

`src/poc/flight-booking.ts` instead verifies the independently observed list-card
structure before merchandise selection. The current top-level card must own one
exact labeled identity and one matching valid date in a unique visible header.
It must contain the public flight-service catalogue image/title pair, one matching
non-empty description and image alt, a unique current `Booking successful` or
`Trip completed` primary status, and one owned rebooking action on the exact
HTTPS Amazon.in `/flights/`
route. The description is compared only inside the browser; no itinerary,
passenger, ticket, payment or service-title facts are returned or exported.

The uniquely owned header details action must use HTTPS Amazon.in
`/pay/transaction-details`, one matching `orderId`, the exact public routing
values `useCase=boson_flights` and `ingress=BOSON_ORDER_HISTORY`, and a bounded
non-empty opaque route token. Duplicate/alias identity parameters, other hosts,
paths, ports, credentials, fragments and unknown query fields reject proof.
The classifier never opens the transaction or rebooking page. Product/image,
status, header and action ownership, visibility, DOM bounds and complete item
accounting must all agree, including revalidation around the header read. Direct
evidence text is bounded separately from ignored inert script/style metadata. Missing, hidden, historical, extra or conflicting
candidate evidence raises `LIST_FLIGHT_UNVERIFIED` and stops publication.
Primary and secondary booking-status roles must independently belong to the same
card and delivery box, outside the header and product region. A separately owned
non-success declaration (such as `Booking cancelled` or `Booking pending`)
rejects proof even when the primary still says `Booking successful` or
`Trip completed`. Either accepted state must come from the unique visible
primary wrapper and its owned text role; secondary-only proof, extra primary
roles and additional accepted-state declarations (even identical copies) fail.
Unknown explicit secondary booking/trip/flight status declarations also fail. Hidden,
accessibility-hidden or historical contradictory declarations are conservative
blockers, not discarded evidence. Status matching does not inspect itinerary or
product descriptions; ordinary secondary confirmation and travel wording remain
valid. The second read checks the exact verified status as well as route and
header facts; switching between the two accepted statuses during that read or
across duplicate cards is a conflict.

Other booking states, services and changed layouts remain unsupported.

Verified bookings consume no merchandise slot or order/line index. Pagination
duplicates are revalidated against classification, date, header total and opaque
route consistency and counted once; contradictions fail. Outside-window cards
are fully verified and date-accounted without incrementing exclusions. This
includes historical `Trip completed` bookings older than the rolling merchandise
window: they cannot trigger the merchandise cutoff or hide current regular/Now
orders later on the page or subsequent pages. Unverified historical candidates
still stop publication; age alone never authorizes a skip. In-window/newer excluded-only
pages continue pagination. As with existing service exclusions, booking dates do
not trigger the merchandise date cutoff; that boundary remains driven by listed
merchandise. The order and page ceilings remain unchanged. Internal
`flightBookingsExcluded` and count-only `LIST_FLIGHT_BOOKING_EXCLUDED` events do
not enter merchandise JSON. Wallet funding, Alexa+, normal/Now merchandise,
cancellation, reconciliation and atomic publication retain their contracts.

Before classifying each list card, diagnostics clear the previous merchandise
selection context. Once its candidate ID/date parse and validate, the private
failure report's `order` identifies that candidate using only ID/date/currency,
without a merchandise `orderIndex`, total or service facts. Missing candidate
identity leaves `order` absent. `LIST_FLIGHT_UNVERIFIED` therefore no longer
attributes a rejected booking to the previous purchase. Candidate attribution
does not add a selected order or change merchandise JSON/Sheets. The report
validator accepts this index-free candidate shape; console/notification text
continues to contain fixed stage/reason codes only. Successful service exclusions
clear candidate attribution, retaining their existing count-only diagnostic audit.

Regression fixtures are entirely fictional. Offline tests cover both supported
statuses, hidden/secondary/stale/contradictory evidence, status changes on
revalidation and pagination duplicates, historical bookings before regular/Now
merchandise, date boundaries, diagnostic persistence and atomic no-output on
failure. These tests do not establish compatibility with a live Amazon.in card
or validate the owner's scheduled rolling-window run; those checks are unperformed
and need separate authorization.

Recovery requires a separate reviewed change when the verified structure changes;
do not widen a selector or turn a failed detail read into exclusion. This source
correction does not deploy itself. Any live export, synchronization, stable-branch
update or scheduler operation needs separate owner approval. Synthetic offline
fixtures contain invented records and structure, never copied authenticated HTML.
Owner-local inspection of one observed booking is not full-window live export
validation; all personal evidence stays outside Git and shared logs.

### Audited free Alexa+ digital upgrade (Issue #22)

List discovery recognizes canonical `D01-NNNNNNN-NNNNNNN` identifiers as well as
numeric IDs and UUIDs. Recognition never grants eligibility or exclusion. A visible
card with missing, malformed, unfamiliar or conflicting identifiers/dates stops
the export; it cannot disappear through an identifier-parser miss.

The owner policy in [Issue #22](https://github.com/2HarshaRaj/amazon-order-history-csv-download-mcp/issues/22)
classifies the identified free Alexa-to-Alexa+ activation as a non-merchandise
upgrade. Amazon's rendered page does not literally say `free upgrade`; that
meaning comes from the explicit owner decision. `src/poc/digital-upgrade.ts`
requires independent current evidence for the exact public catalogue service and
seller, digital product-link presentation and zero charge. Neither the word
Alexa, a D01 prefix nor an amount of zero supplies this proof by itself.

The current card must own one matching D01 identity, valid in-window date, one
complete exact service image/title pair, a uniquely owned details action and an
unambiguous zero INR header total. Its independently opened detail page must keep
that exact selected ID through all committed allowlisted URLs. The unique owned
detail region must independently identify the same ID/date, one complete service
row, the exact service ASIN and seller identity, the observed digital link form,
an explicit current zero item price and both zero subtotal and `Total for this
Order` declarations. Hidden, historical, extra, malformed or conflicting facts,
unknown quantities, other merchandise and unavailable sources reject exclusion.
The original card and header are revalidated after the separate detail read.
Only the recognized screen-reader/visible copies inside the same owned price
field may duplicate zero; their whitespace is presentation, not financial proof.

At most one distinct qualifying upgrade is excluded in a requested window.
Matching pagination duplicates are revalidated and counted once; another distinct
digital activation or an unknown/charged digital product remains unresolved and
stops publication. Exclusions consume no merchandise slot or line/order index,
and an excluded-only page cannot stop pagination at the merchandise date cutoff.
Outside-window D01 cards remain date-accounted and are not claimed as exclusions.
There is no generalized digital purchase adapter or change to the merchandise
JSON contract, Amazon Now parsing, wallet proof, reconciliation or atomic output.

The internal list result's aggregate `audit` reports `digitalOrdersExcluded`,
`walletFundingExcluded`, `flightBookingsExcluded`,
`creditCardBillPaymentsExcluded` and `unresolvedOrders`. These
counters are available to the
owner-private monthly coverage audit and are not added to merchandise JSON.
`LIST_DIGITAL_UPGRADE_EXCLUDED` counts unique verified exclusions; the first
unresolved card emits `LIST_ORDER_UNRESOLVED` with count 1 before failure.
Digital proof failures use `LIST_DIGITAL_UNVERIFIED`. These fixed categorical
events have no merchandise index, raw order ID, product name, URL or DOM content.
A zero unresolved count covers observed cards only: reaching an order/page cap
does not establish complete-window coverage. The independent audit must also
prove the pagination boundary and account for every in-window included or
explicitly excluded card before claiming completeness.

Tests use fictional orders and local intercepted HTML. Public catalogue identities
bind the narrow policy; no owner's order identifier, real purchase fixture,
address, payment data or authenticated HTML is committed. Private evidence and
live validation results remain outside Git. No production exclusion configuration,
PDF subsystem, synchronization or deployment is introduced.

Issue #20 remains open for independent inspection of this correction. Any further
owner-local evidence should contain only masked tag/role/stable-attribute
structure, field meanings and uniqueness/visibility counts; do not share personal
HTML, screenshots, IDs, prices, URLs, balances or credentials. Another isolated
live validation, synchronization, merge or deployment needs separate approval.

Confirmed unpriced cancellations retain the existing constrained null-money
representation only when the list has no total, cancellation is independently
confirmed on Order Details, cancelled list items exist, no adjustments exist, and
no visible eligible detail Grand Total is declared. An invalid or conflicting
detail declaration cannot activate this fallback. Unsupported layouts require a
parser update and fail closed.

Purchase totals and tender sources are distinct: vouchers and gift-card balances
fund an order; they are not inferred discounts or additional purchases. Neither
payment sums nor item/fee sums can substitute for an independently extracted
gross total. Reconciliation still requires items plus explicit adjustments to
match that gross total within one paise before atomic output publication.

This local JSON contract excludes recipient names, addresses, payment/card and
gift-card data, tracking data, invoice contents, and browser session data. It
does not upload data or integrate with Google Sheets, Fold, or any consumer
repository.


### Failure diagnostics

Fatal JSON export failures automatically create a separate, private JSON
diagnostic report in `~/.amazon-order-history-poc/failure-reports/` (on Windows:
`$HOME\.amazon-order-history-poc\failure-reports`). No debug flag is required.
This directory is outside Git repositories and separate from the exported JSON.
Console output and scheduled operational logs contain only stage/reason codes,
counts, and whether the report was saved. Exit status remains 1 on failure;
authentication failures still leave Chromium open for manual sign-in.

Amazon Now adds categorical checkpoints to the existing bounded event list:
`NOW_NAVIGATION`, `NOW_DETAILS_CONTROL`, `NOW_TRACKING_IDENTITY`,
`NOW_DIALOG_OPEN`, `NOW_DIALOG_IDENTITY`, `NOW_BILL_SUMMARY`,
`NOW_ITEMS_FEES`, and `NOW_PARSING`. These record entry into an operation,
not proof that it succeeded. The DOM reader returns only allowlisted failure
categories for diagnostics: `NOW_DOM_BOUNDS_INVALID`,
`NOW_TRACKING_IDENTITY_INVALID`, `NOW_DIALOG_IDENTITY_INVALID`,
`NOW_ORDER_STATUS_UNSUPPORTED`, `NOW_BILL_SUMMARY_INVALID`,
`NOW_BILL_ROW_INVALID`, `NOW_ITEM_OWNERSHIP_INVALID`, and
`NOW_ITEM_FIELDS_INVALID`. Parsing/reconciliation retains its existing exact
reason codes, including `TOTAL_MISMATCH`. Playwright timeouts retain category
`timeout`; unexpected errors use `operation-failed` without their messages or
stacks. A transport failure during the DOM read can only identify the entered
read operation; internal checkpoints are available when the bounded read returns.
These additions contain only fixed codes, elapsed time and the selected order
index, without adding IDs, amounts, product text, URLs or page content. They do
not change extraction acceptance rules or capture partial snapshots as evidence.

Inside `parseNowSnapshot`, item-facts rejections add one fixed event before the
unchanged terminal `items/ITEM_FACTS_INVALID` failure:

| Event reason | Rejected item facts |
| --- | --- |
| `NOW_PARSE_QUANTITY_MISSING` | No quantity-signal field. |
| `NOW_PARSE_QUANTITY_DUPLICATE` | Multiple quantity-signal fields, even if identical. |
| `NOW_PARSE_QUANTITY_INVALID` | The sole quantity field fails the existing explicit grammar, range or positive safe-integer check. |
| `NOW_PARSE_NAME_MISSING` | No product-name field, or a blank sole name. |
| `NOW_PARSE_NAME_DUPLICATE` | Multiple product-name candidates. |
| `NOW_PARSE_IDENTIFIERS_CONFLICT` | Validated image/link identifiers disagree. |

The event includes only fixed stage/reason, elapsed time, the selected order
index when available, and `lineIndex`: the zero-based snapshot item index bounded
to 0–99. The existing report-level `lineIndex` also identifies that failing row;
no partial item facts are captured. Attribution follows the original validation
order and stops at the first rejected row/condition. A quantity-signal field
means the existing conservative recognizer matched, not that its grammar is
valid. Earlier DOM ownership or snapshot-shape failures retain their own codes
without inventing a parser item index. Price and reconciliation failures retain
their existing reasons. These events contain no raw text, identifiers, monetary
values, URLs, selectors, DOM or exception messages. Parser acceptance, wallet
classification, merchandise selection, export JSON and atomic publication are
unchanged.

Merchandise ownership rejections use the following fixed subreasons. The generic
`NOW_ITEM_OWNERSHIP_INVALID` remains allowlisted as a compatibility fallback;
every current ownership abort site has a specific attribution.

| Reason | Existing rejection |
| --- | --- |
| `NOW_NON_ITEM_REGION_INVALID` | A recognized decorative/status/payment region has an invalid boundary or contains merchandise/bill evidence. |
| `NOW_ITEM_QUANTITY_MISSING` | No visible quantity candidates remain after exclusions. |
| `NOW_ITEM_EVIDENCE_EXCESSIVE` | Quantity or image evidence exceeds the existing 100-candidate bound. |
| `NOW_ITEM_QUANTITY_AMBIGUOUS` | A candidate row scope does not contain exactly one quantity. |
| `NOW_ITEM_IMAGE_AMBIGUOUS` | A candidate row scope contains multiple merchandise images. |
| `NOW_ITEM_BOUNDARY_INVALID` | The bounded row search reaches an invalid scope or conflicts with an excluded region. |
| `NOW_ITEM_ROWS_OVERLAP` | Candidate merchandise rows contain or overlap each other. |
| `NOW_ITEM_IMAGE_OWNER_INVALID` | An image does not have exactly one merchandise owner. |
| `NOW_ITEM_LINK_OWNER_INVALID` | A product link does not have exactly one merchandise owner. |
| `NOW_ITEM_PRICE_OWNER_INVALID` | Current price evidence does not have exactly one merchandise owner. |

Attribution follows the existing validation order and stops at the first
rejection. At the evidence-limit check, missing quantities take precedence over
excessive evidence. At the final ownership check, images precede product links,
which precede current prices, independently of their DOM order. These codes add
no counts, text, selectors, DOM snapshots or financial facts. They identify the
rejected condition without explaining its live cause or relaxing any rule.

Reports contain available validated order IDs, dates/cancellation status, the
zero-based selected order index, product names/ASINs, quantities, monetary facts
in integer paise, adjustments, extraction/fallback sources, bounded technical
events and stage timings, and runtime versions where available. Reconciliation
records item and adjustment sums, expected and actual totals, and
`differencePaise = actualPaise - expectedPaise` (tolerance: one paise). Missing
facts stay missing; diagnostics do not infer the cause of the first-order
failure. The export contract and validation rules are unchanged. No additional
payment pages are visited and no payment categories are collected.

**Treat these reports as private purchase records.** Inspect them only on the
owner's machine; do not paste or attach the full report to chat, GitHub, CI,
notifications, shared folders, or cloud-synced storage. Reports omit HTML, screenshots, wholesale responses,
credentials, tokens, cookies, passwords, OTPs and payment secrets.
The protected report retains bounded exception names, messages and stacks
after redaction. Source frames include function, file, line and column where
available. The compiled CLI resolves source maps to the TypeScript sources.
Reports can contain real order facts, product titles, local paths, and validated
money. Keep reports on the owner's machine.
To open the latest report locally on Windows:

```powershell
$diagnosticDir = Join-Path $HOME '.amazon-order-history-poc\failure-reports'
$latestReport = Get-ChildItem -LiteralPath $diagnosticDir -File -Filter 'failure-*.json' |
  Sort-Object Name -Descending | Select-Object -First 1
if ($latestReport) { notepad.exe $latestReport.FullName }
```

For troubleshooting outside the owner's machine, share only `failure.stage`,
`failure.reason`, `failure.category`, and counts after checking them. A message
that the report is unavailable means the local write/cleanup or permission check
failed; the original export failure and exit status are preserved. Check free
disk space and access to the diagnostic directory without posting private paths
or file contents. Reports use owner-only Windows ACLs (via local PowerShell) or
POSIX directory/file modes `0700`/`0600`. If access cannot be restricted, the
report is not written. Do not relax permissions to make reporting work.

Strict export reports and resilient fatal and pending reports apply the shared
30-day retention limit, with a maximum of 50 managed files at 128 KiB each
(6.25 MiB total). Strict reports cap item/adjustment lines at 100
and technical events/timings at 200; `truncated` flags omitted evidence. The
writer validates the complete report against a strict recursive runtime allowlist
before touching the filesystem; unexpected fields or unsafe values reject the
report. It uses exclusive temporary files and atomic rename. Capacity eviction
of valid reports happens only after a new report is published, so a failed
write or rename preserves existing valid evidence. Cleanup only handles
recognized report filenames, skips links and directories, and removes abandoned
temporary files after an hour. Expiry runs when the exporter runs, not as a
background service. To delete evidence sooner, stop the exporter, open the
`failure-reports` folder locally, and delete only its generated
`failure-<timestamp>-<UUID>.json` / `.json.tmp` files. Leave the sibling
`browser-data` profile intact.

### Verified credit-card bill payment exclusions (Issues #40 and #44)

Strict and resilient Amazon.in discovery use the same list-card check. A bill
candidate must have a current owned header with an independently verified
numeric order ID and purchase date, one current owned **Credit Card Bill**
product title, and one current owned **Pay Bill Again** action. The current
header must own a single same-origin Amazon.in `/pay/transaction-details`
action. Its one canonical `orderId` must match the card and its one canonical
`useCase` must be `hfc_credit_card`. If present, `ingress` must identify
`HFC_ORDER_HISTORY`. Competing details actions, identities or transaction
types fail the check. Discovery reads link attributes and leaves both
actions untouched.

Discovery checks the whole card for additional product titles, catalogue
links, item markers and retail purchase actions, including hidden or nested
evidence. An optional linked image must correspond to the same item as the
title. A candidate with ambiguous or mixed merchandise fails closed with
`LIST_CREDIT_CARD_BILL_UNVERIFIED`. The transaction type supplies the independent
bill evidence, so a merchandise title lookalike alone stays on the ordinary
merchandise path.

Scripts, stylesheets, descriptor text, and incidental presentation controls
can vary. The classifier uses the resulting rendered card and its owned
business facts. It leaves script bodies and payment descriptors out of the
classification evidence and shares neither in diagnostics.
The existing retail route guard still rejects an unexpected details redirect.

Verified in-window bills contribute one exclusion and use zero merchandise slots.
Excluded-only pages continue discovery, and bill dates do not set the strict
merchandise cutoff. Strict list discovery revalidates repeated appearances and
counts a consistent identity once. Resilient coverage rejects repeated
identities under its existing enumeration proof. An outside-window bill
contributes only to resilient `outsideWindowCount`. Strict JSON keeps the
existing metadata and merchandise document shape. Resilient v3 records the
identity, date and reason in `exclusions` and increments
`counts.creditCardBillPayment`. A bill never becomes a selected identity,
outcome or merchandise fact. The internal count-only
`LIST_CREDIT_CARD_BILL_PAYMENT_EXCLUDED` audit has no merchandise index or
payment payload. Keep owner-private diagnostic and export files local.

### Opt-in resilient Amazon.in export (contract version 3)

The existing `export:poc` command defaults to strict all-or-nothing JSON. The
resilient producer uses a separate envelope. The matching PAL consumer changes
are tracked in [PAL Issue #312](https://github.com/2HarshaRaj/personal-automation-library/issues/312).
The v3 consumer must pin the reviewed producer tree, bind the invocation, and
validate the entire envelope before projecting verified orders. Reject v2,
earlier versions and malformed v3. The exit codes, status line, output
directory and verified merchandise schema are the same as in v2.

#### Invocation and exits

After building, call the CLI directly if the caller needs to capture only the
producer's sanitized stderr. Use a fresh lowercase UUID v4 for each invocation
and a unique output under a dedicated private directory.

```powershell
$batch = '01234567-89ab-4cde-8f01-234567890abc' # Fictional. Generate a fresh UUID v4 per attempt.
$output = Join-Path $env:LOCALAPPDATA "amazon-orders\test-run\amazon-resilient-results\$batch.json"
node.exe dist/poc/export-json.js --mode resilient --batch-id $batch --start-date 2026-09-02 --end-date 2026-09-03 --max-orders 50 --output $output
```

Each flag takes one value. Resilient arguments cannot repeat. Dates are inclusive,
valid `YYYY-MM-DD` dates in one calendar year, with start on or before end.
`--max-orders` defaults to 20 and accepts canonical integers from 1 to 50.
`--output` must be an absolute path outside Git checkouts and end with
`amazon-resilient-results/<batch-id>.json`. The named directory is made
owner-only on Windows and Linux/macOS. Linked/reparse directories, unsafe
existing file entries, and ACL/write errors fail closed. A sibling private
temporary file is atomically renamed after all validation and browser shutdown.
Use a new batch ID and verify the expected path is absent before spawning.
A failed operation can leave an older destination intact, so an existing
file alone grants no authorization to consume it.

| Exit | Disposition and consumer behavior |
| --- | --- |
| `0` | `complete` envelope. Every selected order verified. A proven empty window is complete. |
| `2` | `partial` envelope. Discovery is complete and one or more outcomes are explicitly order-local. All-unresolved is also partial and has zero verified orders. |
| `1` | Fatal. No consumable envelope for this invocation. Authenticate manually if challenged. Keep pending records and any prior completeness checkpoint. |

In resilient mode the process emits `AMAZON_RESILIENT_RESULT complete verified=N unresolved=N excluded=N`
or the same line with `partial`. A fatal exit emits
`AMAZON_RESILIENT_FATAL <reason>`, with an additional fixed manual sign-in
message for authentication. These lines contain counts and fixed codes.
Treat missing, conflicting, or unknown exit/status evidence as fatal.

#### Owner-local fatal and pending diagnostics

A resilient fatal produces one report in the [protected failure directory](#failure-diagnostics).
Inspect `failure` for the typed stage, reason and category, and `fatal` for
the phase, last entered checkpoint, exception chain and source frames. The
report records order identity, date and available item facts where relevant.
Expected and observed detail identities, summary and Grand Total counts,
parsed amounts, and reconciliation are kept when available. Navigation evidence
uses fixed route names and status codes. The failure-time DOM probe collects
bounded selector counts and recognized merchandise titles before browser cleanup.
Missing or unsafe fields are omitted. The report marks unavailable DOM,
unusable sections and truncated content.

Discovery and retail checks contribute nested `discovery` and `retail`
evidence. Discovery records the first rejected predicate, filter, current page,
cursor and known counts. Retail records the failed scope or owned field, row
index, counts, expected semantics or value, and bounded actual representations.
Excerpts use a field vocabulary allowlist and carry omission or truncation
flags. Pending orders produce individual reports under the same ACL, retention
and size limits. Their `pending` section records the reason, bounded navigation
and available order-total proof. Evidence is captured before advancing to the
next order and stays owner-local even if the batch later fails. Share only
fixed codes and counts.

A report write failure emits the fixed owner-local report warning to stderr
and preserves the run's disposition. A fatal run emits one
`AMAZON_RESILIENT_FATAL` marker with exit 1, withholds the envelope and
preserves previous output.
Browser shutdown and output failures use the same protected reporter.

#### Discovery and historical retry

The producer records the date at the start of the invocation in
`Asia/Kolkata` as `coverage.discoveryDate`. If the requested dates are
exactly that date and the preceding 13 calendar days, all in one calendar
year, it enumerates Amazon.in’s **Last 30 days** filter (`last30`). PAL
must capture its expected India date at invocation and reject a mismatched
discovery date. The producer also refuses recent coverage if India’s date
changes during discovery. Every other same-year request uses the calendar
year filter (`year-YYYY`) for the requested dates.

The bounded read-only inspection found matching records for one same-year
14-day window in the recent, three-month and year listings. It confirmed
that the recent filter included merchandise, Amazon Now, vouchers, wallet
funding and flights. Exact trailing-period cutoffs, other accounts and
cross-year rolling coverage remain unverified. This contract refuses cross-year
requests with `ARGUMENT_INVALID`. A caller can split such a window into
separate same-year requests at December 31 and January 1 and use each result
only for its independently proven dates.

Last 30 days requires all of the following on every request:

- Each list navigation must preserve `timeFilter=last30` in the URL. The
  native `#time-filter` selector must have a single selected `last30`
  option labeled “Last 30 days”, including when the styled control hides
  the native select.
- The visible “N orders placed in” count sharing the filter’s control must
  agree across pages and reconcile with all unique owned cards, including
  records outside the requested dates and independently excluded services.
- Each pager must identify the displayed page. Follow every owned Next
  link until one visible pager declares Next disabled, with no enabled
  Next action or later numbered page. The count alone cannot establish the
  end. This applies to one-page and zero-record results. If that UI omits
  terminal evidence, the request fails with `DISCOVERY_UNPROVEN`.

The outside-card text check ignores raw text in HTML `<noscript>` when
Chromium confirms scripting is enabled and both the text-only element and
its text range have no layout rectangles. It also exempts the exact
`1 order placed in` element after the unique, current
count passes the selected-filter ownership check. Explicit unowned
order-card markers and other visible or hidden order evidence still fail
discovery. The producer still requires count reconciliation and terminal
pagination proof for Last 30 days.

For the calendar-year filter, `DISABLED_NEXT` is explicit terminal proof.
If the year pager is absent, `YEAR_COUNT` is accepted with a count owned by
the selected year filter and exactly that many unique cards. `EMPTY_YEAR`
requires a filter-bound zero count, no records and no enabled Next action.
If a year count is present, it must agree across pages and reconcile with
all cards. A calendar-year result can still fail on an unrelated card whose
owned identity, original purchase date or other required list facts cannot
be proved.

Both strategies completely traverse their chosen filter before returning
detail candidates. Neither stops on an old card or assumes chronological
order. The first URL uses no cursor or `page=0`. A displayed page 2 uses
`page=1`, and each owned Next advances by one. The calendar-year strategy
also retains support for consistent `startIndex` offsets advancing by ten
after a page with ten records. Enabled Next with no link, a skipped or
repeated position, contradictory displayed ordinals, changed filters,
duplicate identities and unsafe routes fail globally. Exact inclusive
requested dates determine which orders and verified exclusions reach the
envelope. Every scanned card must have independently verified owned identity
and purchase date. A “Subscription charged on” date alone is insufficient.
Such a card blocks discovery if encountered until its original date can be
verified. It is counted as neither an exclusion nor an out-of-window record.

Traversal allows up to 20 pages and 100 observed cards per page. An enabled
Next after page 20 is fatal. More than the requested selected ceiling is
fatal. Exactly 50 selected records is always fatal, including when few
would verify. At a lower requested ceiling, exactly that many selected
records can complete only with positive end proof. There is no automatic
fallback from an unproven recent result. A batch can still exceed the page
bound using either source.

For a historical pending identity, request the original date as both start
and end and match the returned exact ID and date. Split wider same-year
chunks to reduce selected counts. Each batch still needs proof of full-year
enumeration. An absent or unresolved identity remains pending.

Exact-ID search is a separate follow-up. The observed positive result markup
used an owned details link carrying the exact ID beside a matching date.
It did not expose the full visible ID or ordinary history card structure,
and Amazon Now could show several same-ID actions. A future lookup contract
should bind the stored ID and original date, require an owned, unambiguous
allowlisted detail route with exact identity, and run the existing per-order
validation before returning verified facts. Missing, conflicting and
unsupported results remain pending. Search cannot establish list coverage.

#### Exact envelope shape

All objects are strict. Reject unknown keys, versions, enums, non-finite
amounts, misleading counts or incomplete partitions. The runtime validator
is `src/poc/resilient-contract.ts`.

| Field | Contract |
| --- | --- |
| `kind`, `schemaVersion` | Exactly `"amazon-in-resilient-export"` and `3`. |
| `batchId`, `disposition` | The invocation UUID v4 and either `"complete"` or `"partial"`, matching exit. |
| `window` | Exactly `{startDate, endDate}`, bound to the invocation. |
| `coverage` | Exactly `{filter, discoveryDate, termination, pagesScanned, pageLimit, orderLimit, pages, declaredCount, observedCount, outsideWindowCount}`. `filter` is `"last30"` or the exact `"year-YYYY"` bound to the window. `discoveryDate` is the invocation’s expected India date, formatted as `YYYY-MM-DD`. `pageLimit` is 20 and `orderLimit` matches the invocation. `declaredCount` is a nonnegative integer or `null`. Last 30 days requires a declared count and `DISABLED_NEXT`. |
| `coverage.pages[]` | Sequential `{page, records, cursor}` beginning at displayed page 1 with a null cursor, including when the first URL explicitly has `page=0`. Later cursors are `{kind: "page" \| "startIndex", value: integer}`. Page cursors equal the displayed page number minus one. Only the year filter allows offset cursors, which equal ten times that position. `records` counts unique owned cards. A zero-record page is allowed only for a proven empty filter with one page, `declaredCount: 0`, and the filter’s required terminal proof. |
| `selected[]` | Exactly `{orderId, orderDate}` for each in-window selected purchase, at most 49. IDs are canonical numeric Amazon IDs or UUIDs as read from Amazon. |
| `exclusions[]` | Exactly `{orderId, orderDate, reason}`. Reasons are `WALLET_FUNDING`, `ALEXA_PLUS_UPGRADE`, `FLIGHT_BOOKING`, and `CREDIT_CARD_BILL_PAYMENT`. The Alexa+ entry uses the recognized D01 identity and is limited to one. Verified bill exclusions require numeric Amazon order IDs. |
| `outcomes[]` | Exactly one of `{orderId, orderDate, status: "verified", order}` or `{orderId, orderDate, status: "unresolved", scope: "order", reason}` per selected identity. |
| `counts` | Exactly `{selected, verified, unresolved, excluded, walletFunding, alexaPlusUpgrade, flightBooking, creditCardBillPayment}` with nonnegative integer counts. Every key is required even when zero. |

The selected and excluded identity sets must be disjoint and unique. Outcome
IDs and dates must equal the selected set, with one outcome per ID. Verified
nested IDs and dates must equal the outer outcome. The sum of page record
counts equals `observedCount`, which equals selected plus excluded plus
`outsideWindowCount`. `pagesScanned` equals the page array length. Excluded
reason counts sum to `excluded`. Verified plus unresolved equals selected.
Disposition is `partial` exactly when unresolved is positive.

A verified `order` is exactly the existing single Order JSON record. It has
`orderId`, `orderDate`, `orderTotal`, `currency`, optional `status: "cancelled"`,
`orderUrl`, `extractedAt`, `items`, and `adjustments`. Item and adjustment shapes
are the existing shapes described above, with contiguous zero-based indexes
and up to 100 items and 100 adjustments per order. An ASIN is empty or ten
uppercase alphanumeric characters. Quantity is a positive safe integer.
Currency is INR. Money is finite and representable in safe integer paise
after rounding. The existing signed one-paise reconciliation tolerance and
the two existing null-money rules remain in force. Resilient output strips
non-identity routing parameters from validated order URLs. These use
https://www.amazon.in with exactly one orderID parameter. The conventional
path is /gp/your-account/order-details. The Now paths are
/uff/your-account/order-details and /tez/browse/orderTracking. An item
`extractionSource` is `order-detail`, `invoice-safe-fallback`,
`cancelled-order-list`, `amazon-now-order-details`, or
`amazon-now-verified-line-total-only`, subject to its existing shape rules.
Adjustments use `order-detail-summary` or `amazon-now-bill-summary`.

The resilient conventional retail reader takes one bounded snapshot of the
modern `purchasedItems` containers and their owned rows. It preserves DOM order
and separate lines for repeated ASINs and explicit zero-value items. Every row
needs a current product identity. A semantic `orderCard` wrapper can own the
detail merchandise when the conventional detail route, rendered order identity
and authoritative Grand Total have been independently checked. The identity
label and ID must be current and visible in the same detail scope. Ordinary
inline elements can split the label or ID. Concealed text, overlays and
historical markup cannot supply positive identity proof, and concealed
conflicting declarations still veto it. The reader checks
the full ancestor chain and requires current, ordered `shipments`,
`shipmentsLeftGrid`, and `purchasedItems` scopes with owned fixed-left-grid rows.
Intermediate wrappers may vary. Multiple shipment grids and rows can share the
same order wrapper. Competing cards or identities, nested ownership, summary or
overlay merchandise, and fields or links outside the row partition remain fatal.

Quantity accepts equivalent positive safe integers such as `Qty 1`,
`Quantity: 1.0` and `1 unit`. The recognized `purchasedItems` layout uses an
omitted quantity badge for one unit. The observed shipment layout retains the
semantic slot as an empty `div[data-component="quantity"]`. A single current,
structurally blank slot in a proven shipment row is decorative. Its raw nodes
must be bounded ASCII whitespace text, with no generated content. Its allowed
attributes are `data-component="quantity"`, an optional bounded blank
`aria-label`, and an optional exactly empty `class=""`. A class value
containing whitespace or any other character fails the slot proof.

The reader applies the one-unit omission convention when the proven slot is
the sole quantity declaration. When an explicit badge accompanies the slot in
either DOM order, the explicit quantity must pass the usual grammar,
visibility and agreement checks. The slot still counts toward the raw
declaration limit and diagnostic root count. Multiple slots, hidden and
alternate declarations, malformed or conflicting evidence, and incomplete
scans still fail. Quantity attributes and controls on the row itself and its
descendants remain subject to the same checks. The recognized layout supplies
the omission convention independently of financial reconciliation.

The reader requires explicit current INR unit
prices with agreement across visible and accessible evidence. When present, an
owned line total must match the quantity and unit price in paise. Basket
reconciliation still runs independently with one-paise tolerance.
For layouts without a separate line total, the emitted total comes from the
independently evidenced unit price and quantity. The basket total alone cannot
establish either row fact.

Retail traversal and text limits apply to merchandise scopes and evidence
fields. The reader skips script, stylesheet and template payloads during text
traversal and still checks for unowned merchandise declarations across the detail
page. The separate detail identity and Grand Total checks still apply.
The protected failure report records a fixed selector identifier for an
ownership boundary, whether it matched the starting element or an ancestor,
its relative depth, the recognized component where applicable, scope counts
and any observed identity conflict. Retail field reports distinguish absent,
provably empty, explicitly valid and unusable quantity evidence. These facts
describe the reader's decision in the inspected layout. Reports stay
owner-local and retain the existing storage and redaction rules.

Unproven merchandise scope or identity is fatal. Ambiguous owned quantities and
prices on healthy, same-order conventional details with a verified Grand Total
can be pending after complete discovery. Final navigation and page health are
required for those outcomes. A later fatal failure prevents batch publication.
Legacy item and invoice fallbacks remain available in strict mode. The existing
verified ordinary cancellation and Amazon Now monetary rules still apply.
Resilient unresolved outcomes never contain a partially
assembled order, exception message, private route token, or inferred amount.
The envelope contains private IDs and ordinary validated item facts and must
remain owner-local. The only legacy-shaped document PAL may pass to its
consumer is a projection with `metadata: {windowStart, windowEnd, pagesScanned}`
and `orders` built from the verified nested records. The original envelope and
the unresolved set stay outside that consumer.

#### Reason codes

| Scope | Reason | Condition |
| --- | --- | --- |
| Order | `HFC_VOUCHER_UNSUPPORTED` | Owned Google Play voucher and exact same-order HFC route reach the verified transaction-details presentation. Purchase facts remain unsupported. |
| Order | `NOW_CANCELLATION_UNSUPPORTED` | Owned full cancellation reaches same-order Now tracking with a matching rendered identity and cancellation evidence. |
| Order | `RETAIL_ITEM_FACTS_UNVERIFIED` | Proven conventional retail scope and identities, an authoritative detail total and healthy final same-order navigation, with specific owned quantity or price evidence missing, unusable or contradictory. |
| Order | `TOTAL_MISMATCH` | The existing per-order validator rejects reconciliation of returned, separately read facts. The same error from an extractor is fatal. |
| Fatal | `ARGUMENT_INVALID` | Invalid CLI request, including cross-year requests or output binding. |
| Fatal | `AUTHENTICATION_REQUIRED` | Sign-in, an access challenge, or rejected authentication. |
| Fatal | `DISCOVERY_UNPROVEN` | Missing or conflicting list facts or incomplete/ambiguous enumeration. |
| Fatal | `ORDER_CAP_REACHED`, `PAGE_CAP_REACHED` | The positive coverage conditions could not be met within their bounds. |
| Fatal | `ROUTE_UNSAFE` | Unsafe origin or route, or contradicted order identity. |
| Fatal | `SYSTEMIC_FAILURE` | Transport, browser startup or shutdown, rate-limit, or unproven error scope. |
| Fatal | `RESULT_INVALID` | The result or one of its proposed verified orders fails the publishable schema or accounting invariants. |
| Fatal | `OUTPUT_FAILED` | Private output or atomic publication failed. |

#### Synthetic complete empty example

```json
{
  "kind": "amazon-in-resilient-export",
  "schemaVersion": 3,
  "batchId": "01234567-89ab-4cde-8f01-234567890abc",
  "disposition": "complete",
  "window": {"startDate": "2026-09-02", "endDate": "2026-09-03"},
  "coverage": {
    "filter": "year-2026", "discoveryDate": "2026-09-15",
    "termination": "EMPTY_YEAR", "pagesScanned": 1, "pageLimit": 20, "orderLimit": 50,
    "pages": [{"page": 1, "records": 0, "cursor": null}],
    "declaredCount": 0, "observedCount": 0, "outsideWindowCount": 0
  },
  "selected": [],
  "exclusions": [],
  "outcomes": [],
  "counts": {"selected": 0, "verified": 0, "unresolved": 0, "excluded": 0, "walletFunding": 0, "alexaPlusUpgrade": 0, "flightBooking": 0, "creditCardBillPayment": 0}
}
```

#### Synthetic partial example

```json
{
  "kind": "amazon-in-resilient-export",
  "schemaVersion": 3,
  "batchId": "01234567-89ab-4cde-8f01-234567890abd",
  "disposition": "partial",
  "window": {"startDate": "2026-09-02", "endDate": "2026-09-15"},
  "coverage": {
    "filter": "last30", "discoveryDate": "2026-09-15",
    "termination": "DISABLED_NEXT", "pagesScanned": 2, "pageLimit": 20, "orderLimit": 50,
    "pages": [{"page": 1, "records": 2, "cursor": null}, {"page": 2, "records": 3, "cursor": {"kind": "page", "value": 1}}],
    "declaredCount": 5, "observedCount": 5, "outsideWindowCount": 1
  },
  "selected": [
    {"orderId": "111-0000000-0000001", "orderDate": "2026-09-03"},
    {"orderId": "111-0000000-0000002", "orderDate": "2026-09-03"}
  ],
  "exclusions": [
    {"orderId": "111-0000000-0000003", "orderDate": "2026-09-02", "reason": "CREDIT_CARD_BILL_PAYMENT"},
    {"orderId": "111-0000000-0000004", "orderDate": "2026-09-02", "reason": "WALLET_FUNDING"}
  ],
  "outcomes": [
    {
      "orderId": "111-0000000-0000001", "orderDate": "2026-09-03", "status": "verified",
      "order": {
        "orderId": "111-0000000-0000001", "orderDate": "2026-09-03", "orderTotal": 10, "currency": "INR",
        "orderUrl": "https://www.amazon.in/gp/your-account/order-details?orderID=111-0000000-0000001",
        "extractedAt": "2026-09-15T00:00:00.000Z",
        "items": [{"lineIndex": 0, "asin": "B000000001", "productName": "Invented item", "quantity": 1, "unitPrice": 10, "itemTotal": 10, "currency": "INR", "extractionSource": "order-detail"}],
        "adjustments": []
      }
    },
    {
      "orderId": "111-0000000-0000002", "orderDate": "2026-09-03", "status": "unresolved",
      "scope": "order", "reason": "HFC_VOUCHER_UNSUPPORTED"
    }
  ],
  "counts": {"selected": 2, "verified": 1, "unresolved": 1, "excluded": 2, "walletFunding": 1, "alexaPlusUpgrade": 0, "flightBooking": 0, "creditCardBillPayment": 1}
}
```

The [synthetic compatibility fixtures](tests/fixtures/resilient-v3/README.md)
include these examples, a complete bill-only result and rejection cases for v2
and an inconsistent v3 count.

An all-unresolved partial has the same shape with `verified: 0` and one local
outcome for every selected order. For example, an enabled Next after page 20
returns exit `1` with `AMAZON_RESILIENT_FATAL PAGE_CAP_REACHED` and no new
result. Synthetic browser validation establishes only the tested evidence
shapes. Authenticated rollout and paired PAL deployment require separate approval.

#### Phase 1 compatibility and rollback

Phase 1 retains schema version 3, the envelope, markers and verified record
shape. `RETAIL_ITEM_FACTS_UNVERIFIED` expands a closed enum. Older PAL readers
reject envelopes and persisted queue entries containing the new reason. Live
use requires a separately reviewed PAL companion release that accepts the
reason, verifies queue, state and receipt behavior, and pins the exact reviewed
producer tree. The producer candidate can be reviewed and tested offline first.
The shipment quantity-slot correction uses the same reason enum and six
compatibility fixtures. After independent producer acceptance, the deployed
PAL companion requires a separately reviewed repin to the exact corrected
producer tree before a paired release. Merge and deployment require separate
approval.
For rollback, keep a consumer that accepts any reasons already persisted until
the saved queue, state and receipts and the intended rollback versions are
verified compatible. Rolling the producer back alone leaves persisted reasons in place.

## Supported Regions

| Region         | Domain        | Currency |
| -------------- | ------------- | -------- |
| United States  | amazon.com    | USD      |
| United Kingdom | amazon.co.uk  | GBP      |
| Canada         | amazon.ca     | CAD      |
| Germany        | amazon.de     | EUR      |
| France         | amazon.fr     | EUR      |
| Spain          | amazon.es     | EUR      |
| Italy          | amazon.it     | EUR      |
| Netherlands    | amazon.nl     | EUR      |
| Japan          | amazon.co.jp  | JPY      |
| Australia      | amazon.com.au | AUD      |
| Mexico         | amazon.com.mx | MXN      |
| India          | amazon.in     | INR      |
| UAE            | amazon.ae     | AED      |
| Saudi Arabia   | amazon.sa     | SAR      |
| Ireland        | amazon.ie     | EUR      |
| Belgium        | amazon.com.be | EUR      |

## Export Types

### Orders (`export_amazon_orders_csv`)

Fast order summary from the order list page (~0.5s per 10 orders). Best for browsing and basic reporting.

| Column           | Description                                   |
| ---------------- | --------------------------------------------- |
| Order ID         | Amazon order identifier (XXX-XXXXXXX-XXXXXXX) |
| Order Date       | Date order was placed (YYYY-MM-DD)            |
| Total            | Order total amount                            |
| Status           | Delivery status (Delivered, Shipped, etc.)    |
| Items            | Number of items in order                      |
| Address Line 1-7 | Shipping address (up to 7 lines)              |
| Subscribe & Save | Subscription frequency if applicable          |
| Platform         | Always "amazon"                               |
| Region           | Amazon region code (us, uk, de, etc.)         |
| Order URL        | Link to order details page                    |

### Items (`export_amazon_items_csv`)

Detailed item-level export with full order context (~2s per order). Best for expense tracking and accounting.

| Column            | Description                        |
| ----------------- | ---------------------------------- |
| Order ID          | Parent order identifier            |
| Order Date        | Date order was placed              |
| ASIN              | Amazon product identifier          |
| Product Name      | Full product title                 |
| Condition         | New, Used, etc.                    |
| Quantity          | Number of units                    |
| Unit Price        | Price per item                     |
| Item Total        | Quantity × Unit Price              |
| Seller            | Seller/merchant name               |
| Subscribe & Save  | Subscription frequency             |
| Order Subtotal    | Pre-tax/shipping subtotal          |
| Order Shipping    | Shipping cost                      |
| Order Tax         | Sales tax amount                   |
| Order VAT         | VAT amount (UK/EU)                 |
| Order Promotion   | Discount amount                    |
| Order Total       | Final order total                  |
| Order Grand Total | Including all fees                 |
| Order Status      | Delivery status                    |
| Recipient         | Ship-to name                       |
| Address Line 1-7  | Full shipping address              |
| Payment Method    | Card type (Visa, Mastercard, etc.) |
| Card Last 4       | Last 4 digits of card              |
| Product URL       | Link to product page               |
| Image URL         | Product image URL                  |
| Order URL         | Link to order details              |
| Region            | Amazon region code                 |

### Shipments (`export_amazon_shipments_csv`)

Shipment and tracking information (~4s per order, +2s with `fetch_tracking_numbers`). Best for delivery tracking.

| Column            | Description                                |
| ----------------- | ------------------------------------------ |
| Order ID          | Parent order identifier                    |
| Order Date        | Date order was placed                      |
| Shipment ID       | Unique shipment identifier                 |
| Status            | Shipment status text                       |
| Delivered         | Yes/No/Unknown                             |
| Tracking ID       | Carrier tracking number                    |
| Carrier           | Carrier name (Royal Mail, DPD, etc.)       |
| Tracking URL      | Link to carrier tracking                   |
| Items in Shipment | Number of items                            |
| Item Names        | List of product names                      |
| Payment Amount    | Amount charged (falls back to order total) |
| Refund            | Refund amount if any                       |
| Region            | Amazon region code                         |

**Note**: Set `fetch_tracking_numbers: true` to visit ship-track pages and extract actual carrier tracking IDs (e.g., "AZ218181365JE") and carrier names. Without this option, only Amazon's internal tracking URLs are captured.

### Transactions (`export_amazon_transactions_csv`)

Payment transaction details for financial reconciliation.

| Column           | Description         |
| ---------------- | ------------------- |
| Transaction Date | Date of charge      |
| Order ID(s)      | Associated order(s) |
| Payment Method   | Card/payment type   |
| Card Info        | Last 4 digits       |
| Amount           | Transaction amount  |
| Currency         | Currency code       |

### Gift Cards (`export_amazon_gift_cards_csv`)

Gift card activity and balance history.

| Column          | Description               |
| --------------- | ------------------------- |
| Date            | Transaction date          |
| Description     | Activity description      |
| Type            | added/applied/refund      |
| Amount          | Transaction amount        |
| Closing Balance | Balance after transaction |
| Order ID        | Associated order if any   |
| Claim Code      | Gift card claim code      |
| Serial Number   | Gift card serial number   |
| Currency        | Currency code             |
| Region          | Amazon region code        |

## Additional Tools

### Query Tools

| Tool                                | Description                                   |
| ----------------------------------- | --------------------------------------------- |
| `get_amazon_orders`                 | Fetch orders with optional items/shipments    |
| `get_amazon_order_details`          | Get full details for a specific order         |
| `get_amazon_transactions`           | Fetch all transactions from transactions page |
| `get_amazon_gift_card_balance`      | Get current balance and history               |
| `get_amazon_gift_card_transactions` | Get detailed gift card activity               |
| `check_amazon_auth_status`          | Check if browser is logged in                 |

### Invoice PDF download (`download_amazon_invoice`)

Downloads an A4 PDF for one authenticated order after confirming that the print
page contains both the requested order ID and invoice-specific content.

```json
{
  "order_id": "123-4567890-1234567",
  "region": "uk",
  "output_path": "/absolute/path/to/invoice.pdf"
}
```

`output_path` is optional and must be absolute when supplied. The default is
`~/Downloads/amazon-{region}-invoice-{order_id}.pdf`; its parent directory is
created when needed. A successful response reports the saved `path` and exact
`bytes`. Authentication redirects, Amazon error pages, mismatched invoice
identity, rendering failures, and write failures return an MCP error without
publishing a partial PDF or replacing a prior file.

### Transactions Page (`get_amazon_transactions`)

Extracts ALL payment transactions from Amazon's dedicated transactions page (`/cpe/yourpayments/transactions`). Much faster than extracting from individual order pages.

```json
{
  "region": "us",
  "start_date": "2024-01-01",
  "end_date": "2024-12-31"
}
```

### Gift Card Balance (`get_amazon_gift_card_balance`)

Gets your current Amazon gift card balance and recent activity from `/gc/balance`.

```json
{
  "region": "us"
}
```

Returns:

- Current balance
- Recent gift card activity (credits/debits)
- Associated order IDs

### Authentication Check (`check_amazon_auth_status`)

Verify if the browser session is authenticated before running exports.

```json
{
  "region": "uk"
}
```

Returns authentication status, username if logged in, or login URL if not.

## Timeouts & Large Order Histories

When exporting large order histories (100+ orders), the extraction process can take several minutes. MCP clients typically have timeout limits that may need adjustment.

### Estimated Processing Times

| Orders | Estimated Time |
| ------ | -------------- |
| 10     | ~15 seconds    |
| 50     | ~1.5 minutes   |
| 100    | ~3 minutes     |
| 500    | ~15 minutes    |

### Recommendations

1. **Use `max_orders` parameter** to limit extraction scope
2. **Export by year** rather than entire history
3. **Configure client timeouts** if needed (see below)

### Client Timeout Configuration

For OpenCode/Claude Desktop, the timeout is typically set in the MCP client configuration. If you see `MCP error -32001: Maximum total timeout exceeded`, you may need to:

1. Use smaller batches with `max_orders`
2. Configure your MCP client's `maxTotalTimeout` setting (if available)
3. The server sends progress notifications which can reset timeouts if `resetTimeoutOnProgress` is enabled in your client

### Progress Notifications

The server sends progress notifications during extraction:

- `Order X/Y (order-id) - ETA: ~Xm Xs`

These help track progress and can reset client timeouts if configured.

## Development

```bash
# Run in development mode
npm run dev

# Run tests
npm test

# Type checking
npm run typecheck

# Linting
npm run lint
```

Synthetic diagnostic/export tests create fresh directories beneath the canonical
OS temporary root through `tests/helpers/temp-directory.ts`. This avoids Windows
8.3 TEMP aliases without changing TEMP, Git newline settings, or the production
diagnostic writer's strict path, repository, ACL and atomic-publication checks.
Native Windows tests also reject noncanonical aliases and junctions and verify
first/repeated owner-only report writes. Wallet adversarial fixtures exercise
both LF and CRLF explicitly. These tests do not access authenticated Amazon
profiles or Google Sheets.

### Runtime dependency security (Issue #25)

Use `npm ci` for the reviewed source tree, then run `npm audit --omit=dev`
and `npm audit` separately. The audited lockfile selects MCP SDK 1.32.0 and
Zod 4.6.7. Application schemas import `zod/v4` explicitly. The SDK bundles
support for legacy schemas, so package inventory alone cannot establish
which parser a request exercises. The stdio and producer smoke checks run
with Zod v3 validation blocked. Keep the existing bounds before parsing
browser data.

The patched Hono Node adapter in the SDK dependency tree requires Node.js
20 or newer. The Node 18-compatible adapter line still falls within
`GHSA-rmxm-3fg6-px4f`.

The remediation audit found no runtime findings. The full audit found
13 development-only package entries (11 high, 1 moderate, 1 low). They
are Babel, Browserslist and its mapping package, glob and cache packages,
js-yaml, and five TypeScript ESLint entries inherited through Minimatch.
Handlebars was patched within ts-jest's existing range. The remaining
Minimatch advisory, `GHSA-g3hv-75wg-m249`, requires reviewing its lint
parent and supported TypeScript versions before changing the tooling.
A fresh audit may report new findings. npm does not audit the bundled
Chromium binary.

#### Windows `cross-spawn` remediation

Issue #42 moved `cross-spawn` from 7.0.6 to 7.1.0 for CVE-2026-137199.
The lockfile now resolves 7.1.2. Version 7.1.1 first patched CVE-2026-137197,
and 7.1.2 lets batch files found on Windows PATH locate their own directory.
The SDK 1.32.0, ESLint 8.57.1, and Jest's transitive
Execa 5.1.1 all use the same installed copy within their existing ranges.
The newer advisory concerns Windows applications that pass untrusted
arguments when starting a batch command through the affected library.
[CVE-2026-137199 advisory](https://github.com/advisories/GHSA-ghv9-86vm-4v8m),
[CVE-2026-137197 advisory](https://github.com/advisories/GHSA-w3gc-668g-rf8f),
[7.1.2 release notes](https://github.com/moxystudio/node-cross-spawn/releases/tag/v7.1.2).

The reviewed Windows coordinated launcher calls `node.exe`. Its coordinator
starts the exporter through Node's built-in `execFile(process.execPath, ...)`.
The producer's Windows ACL helper also uses built-in `execFile` to call
`powershell.exe` with a fixed script and passes the directory as environment
data. The MCP entry points use the SDK's server-side stdio transport. The
SDK's **client-side** stdio transport imports `cross-spawn` to start a
configured server. No call to that client transport or batch argument flow
through it was identified in the reviewed producer or coordinated paths.
Third-party MCP host behavior and other SDK client use remain outside this
assessment. [Reviewed Windows launcher](https://github.com/2HarshaRaj/personal-automation-library/blob/8c3f46ee490332a175bd405f48c171fc2f7583d5/amazon-orders/windows/Invoke-AmazonOrdersCatchUp.ps1#L324-L345),
[reviewed coordinator](https://github.com/2HarshaRaj/personal-automation-library/blob/8c3f46ee490332a175bd405f48c171fc2f7583d5/amazon-orders/src/coordinated-cli.js#L59-L70).

The December 6, 2026 audit of the 7.1.2 lock reported zero runtime findings.
The full audit reported 36 development-only package entries, including
findings inherited from dependencies (11 high, 24 moderate, 1 low). The
earlier audit recorded 13 entries. The tooling risks below still apply when
development or CI processes untrusted source, configuration, patterns, or
cache files. Run a fresh audit for each reviewed deployment.

| Severity | Packages and development exposure | Follow-up priority |
| --- | --- | --- |
| High (8 entries) | `brace-expansion`, `minimatch`, `picomatch`, and five dependent TypeScript ESLint entries. Lint and test discovery can reach glob matching or expansion. Crafted paths or patterns can affect matching or availability. | Prioritize a coordinated tooling update for untrusted branch and CI jobs. |
| High (3 entries) | `browserslist`, `flatted`, and `js-yaml` through compilation targets, lint caches, and lint or coverage configuration. Custom browser stats, cache data, and YAML configuration are relevant inputs. | Prioritize where jobs consume contributor-controlled config or shared caches. |
| Moderate (1 entry) | `baseline-browser-mapping` in the Browserslist toolchain. Invalid inputs can terminate that development process. | Update with Browserslist. |
| Low (1 entry) | `@babel/core` in test transformations. Source map references in untrusted source can affect development file reads. | Update with Jest and Babel. Review jobs that process untrusted source with access to secrets. |

The audit inventories known advisories at the time of the check. The source
review and offline probes cover the entry points described here.

For coordinated Windows catch-up, PAL validates the producer's reviewed
root Git tree before it invokes the compatible producer CLI. A dependency or lockfile
update requires a separate PAL compatibility pin review, even when the
wire format is unchanged. Verify the final merged producer tree and
validate the paired clean builds before any owner-approved deployment.

### Testing with MCP Inspector

For development and debugging, use the official [MCP Inspector](https://github.com/modelcontextprotocol/inspector) tool instead of running through an AI assistant. This provides:

- **Direct tool invocation** - Call MCP tools directly with custom parameters
- **Real-time response viewing** - See full JSON responses without AI interpretation
- **Faster iteration** - No waiting for AI to process requests
- **Debug visibility** - View raw server output and errors

#### Quick Start

```bash
# Install MCP Inspector globally
npm install -g @modelcontextprotocol/inspector

# Run inspector with this server
npx @modelcontextprotocol/inspector node dist/index.js
```

Then open `http://localhost:5173` in your browser to:

1. See all available tools listed
2. Click a tool to view its schema
3. Fill in parameters and execute
4. View the raw JSON response

#### Example Test Workflow

1. **Test authentication**: Call `check_amazon_auth_status` with `{"region": "uk"}`
2. **Test order fetch**: Call `get_amazon_orders` with a small date range
3. **Test order details**: Call `get_amazon_order_details` with a known order ID
4. **Test exports**: Call any `export_amazon_*_csv` tool

This is the recommended approach for:

- Debugging extraction issues
- Verifying new features work correctly
- Testing region-specific behavior
- Investigating error responses

## Architecture

This project uses a plugin architecture designed for extensibility:

- **Core Framework**: Shared utilities for CSV, dates, currencies, browser automation
- **Platform Plugins**: Amazon-specific extraction logic (future: eBay, AliExpress, etc.)

See [AGENTS.md](AGENTS.md) for detailed architecture documentation.

## Related Projects

- **[QuickFile MCP](https://github.com/marcusquinn/quickfile-mcp)** - MCP server for QuickFile UK accounting software. Use Amazon order exports with QuickFile for expense tracking and VAT reconciliation.
- **[OpenCode](https://opencode.ai)** - Open-source AI coding assistant with MCP support
- **[QuickFile](https://www.quickfile.co.uk/)** - UK accounting software
- **[QuickFile API](https://api.quickfile.co.uk/)** - QuickFile API documentation
- **[Model Context Protocol](https://modelcontextprotocol.io)** - Protocol specification for AI tool integration
- **[AI DevOps Framework](https://github.com/marcusquinn/aidevops)** - Comprehensive AI infrastructure management

## Credits

This project was inspired by [AZAD](https://github.com/philipmulcahy/azad), a Chrome
extension for Amazon order history export. This is an original implementation built
as an MCP server - not a fork or derivative work.

See [CREDITS.md](CREDITS.md) for full acknowledgments.

## License

MIT License - see [LICENSE](LICENSE) for details.

## Contributing

Contributions welcome! Please read [AGENTS.md](AGENTS.md) for development guidelines.
