# Amazon Order History CSV Download MCP - AI Assistant Guide

<!-- AI-CONTEXT-START -->

## Quick Reference

- **Purpose**: MCP server for extracting Amazon order history to CSV
- **Export Types**: orders | items | shipments | transactions
- **Regions**: 16 Amazon country sites supported
- **Architecture**: Core framework + platform plugin design

**Key Commands**:

```bash
npm run dev          # Development mode (uses local core)
npm run start        # Production mode (syncs core first)
npm run test         # Run all tests
npm run build        # Compile TypeScript
```

**MCP Tools**:
| Tool | Description |
|------|-------------|
| `get_amazon_orders` | Fetch order history for date range |
| `get_amazon_order_details` | Get details for specific order |
| `download_amazon_invoice` | Download a validated order invoice PDF |
| `export_amazon_orders_csv` | Export orders summary CSV |
| `export_amazon_items_csv` | Export items detail CSV |
| `export_amazon_shipments_csv` | Export shipments/tracking CSV |
| `export_amazon_transactions_csv` | Export payment transactions CSV |
| `check_amazon_auth_status` | Check browser session auth |

**Agent**: `@amazon-order-history` - Unified agent for all export types

<!-- AI-CONTEXT-END -->

## Project Overview

This MCP server enables AI assistants to extract Amazon order history and export
it to CSV format. It uses Playwright for browser automation and supports all
major Amazon regional sites.

### Supported Amazon Regions (16)

| Region         | Domain        | Currency | Tax Fields |
| -------------- | ------------- | -------- | ---------- |
| United States  | amazon.com    | USD      | Sales Tax  |
| United Kingdom | amazon.co.uk  | GBP      | VAT        |
| Canada         | amazon.ca     | CAD      | GST, PST   |
| Germany        | amazon.de     | EUR      | VAT        |
| France         | amazon.fr     | EUR      | VAT        |
| Spain          | amazon.es     | EUR      | VAT        |
| Italy          | amazon.it     | EUR      | VAT        |
| Netherlands    | amazon.nl     | EUR      | VAT        |
| Japan          | amazon.co.jp  | JPY      | -          |
| Australia      | amazon.com.au | AUD      | GST        |
| Mexico         | amazon.com.mx | MXN      | IVA        |
| India          | amazon.in     | INR      | GST        |
| UAE            | amazon.ae     | AED      | VAT        |
| Saudi Arabia   | amazon.sa     | SAR      | VAT        |
| Ireland        | amazon.ie     | EUR      | VAT        |
| Belgium        | amazon.com.be | EUR      | VAT        |

## Architecture

### Core + Plugin Design

```
src/
├── core/                    # Shared framework (future: separate package)
│   ├── types/              # Universal interfaces
│   ├── utils/              # CSV, date, currency utilities
│   ├── browser/            # Playwright automation helpers
│   └── mcp/                # Base MCP server class
├── amazon/                  # Amazon-specific plugin
│   ├── adapter.ts          # IPlatformPlugin implementation
│   ├── regions.ts          # 16 regions configuration
│   └── extractors/         # DOM extraction strategies
└── tools/                   # MCP tool implementations
```

### Core Sync System

The project supports two operational modes:

| Mode      | Use Case     | Core Location                         |
| --------- | ------------ | ------------------------------------- |
| Consumer  | End users    | `src/core/` (bundled, auto-updates)   |
| Developer | Contributors | Sibling repo via `CORE_DEV_MODE=true` |

## Development Guidelines

### Shell Script Standards

All shell scripts must follow these rules:

- Every function must have explicit `return 0` or `return 1`
- Never use positional parameters directly - assign to local variables
- Define constants for strings used 3+ times
- Zero ShellCheck violations required

### TypeScript Standards

- Strict mode enabled
- No implicit any
- All functions must have return types
- Use Zod for runtime validation of external data

### Testing Requirements

- Unit tests for all utilities
- Integration tests with HTML fixtures
- Docker-based isolated testing environment
- Minimum 80% code coverage target

### Hardened Amazon.in classification boundary

The scheduled JSON path is developed from `poc/harden-amazon-orders`. Keep its
merchandise detail identity/total checks fail-closed. An unexpected details URL,
redirect or extraction error is never proof that an order is non-merchandise.
List-stage exclusions require independent current owning-card identity/date and
the verified facts for that service. Missing or contradictory candidate
evidence must fail. Credit-card bill exclusions use owned product and action
facts, a matching transaction route and absence of additional merchandise.
Wallet-only exclusions use the owned exact title, public wallet catalogue entry,
matching order ID and date, with consistency checks on any declared wallet route.
Payment status and action markup are independent of that proof.
Keep exclusions outside merchandise limits and merchandise JSON, and account for unique
exclusions and dates across pagination. Internal
flight route tokens are memory-only consistency checks, never diagnostic facts.
Capture fatal causes, source stacks and bounded order/navigation evidence in the
protected owner-local reporter before browser cleanup and public CLI conversion.
Use typed or sanitized facts and keep secrets, raw DOM and raw responses out of reports.

For resilient conventional retail, use one bounded snapshot of owned rows to
emit quantity, current INR unit price and line total. Preserve row order and
every credible row, including repeated ASINs and explicit zero. Only the
recognized purchased-items layout supports the omitted badge convention.
For the semantic order-card exception, bind current shipments and shipment
grids to a proven conventional detail route, rendered identity and Grand Total.
Check all ancestors and the full merchandise partition. A single current
quantity DIV in an owned shipment row can be decorative when bounded raw nodes
and attributes prove the slot is blank. Accept an optional `class=""` on that
slot with the existing blank-label and ASCII whitespace checks. The sole
proven slot can represent the omitted badge. Beside a valid explicit badge the
slot contributes to raw declaration limits and diagnostic rootCount, while the
explicit declaration supplies quantity. Multiple slots and hidden, alternate,
inert, malformed, contradictory or truncated quantity evidence still fail.
Keep scope boundary identifiers and quantity evidence states in the typed
private report.
Unverified owned quantity or price can yield `RETAIL_ITEM_FACTS_UNVERIFIED` only
after complete discovery and authoritative detail identity, total and final
navigation and health checks. Save protected pending evidence before advancing
the per-order trace. Later systemic failure vetoes batch publication.
Keep strict and Amazon Now extraction separate from this retail change.
Before live use, a reviewed PAL companion release must support the expanded
v3 reason enum. Repin the deployed companion to the exact corrected tree only
after independent producer acceptance and separate repin review. Merge and
deployment require separate approval. Rollback must account for persisted
reasons. See the README for compatibility and rollback.

Use invented offline fixtures, not saved account HTML, for regression tests.
Itinerary text, passenger/ticket/payment data and actual order identities must
never reach source, Issues, PRs or shared logs. Authorized owner-local inspection
must avoid competing with the scheduled runner/profile; source implementation
and read-only diagnosis do not authorize live exports, synchronization, scheduler
changes or deployment. See the README classification policies and limitations.

## File Structure

```
amazon-order-history-csv-download-mcp/
├── .agent/                  # AI context and scripts
├── .github/workflows/       # CI/CD pipelines
├── .opencode/agent/         # OpenCode agent symlinks
├── configs/                 # Configuration templates
├── scripts/                 # Build and sync scripts
├── src/                     # TypeScript source
├── tests/                   # Test suites
├── AGENTS.md               # This file
├── README.md               # User documentation
├── CHANGELOG.md            # Version history
├── CREDITS.md              # Acknowledgments
└── package.json            # Dependencies
```

## Security

### Credential Storage

- Browser session data stored in `.browser-data/` (gitignored)
- No credentials stored in code or config files
- Session cookies managed by Playwright

### Data Privacy

- Order data processed locally only
- No data sent to external services
- CSV files stored in user-specified locations

## Version Management

All version references must stay synchronized:

- `VERSION` file
- `package.json` version field
- `README.md` badges
- `CHANGELOG.md` headings

## Contributing

See [CREDITS.md](CREDITS.md) for acknowledgments and contribution guidelines.

## Related Projects

- [AZAD](https://github.com/philipmulcahy/azad) - Inspiration (Chrome extension)
- [ecommerce-order-history-csv-download-mcp-core](https://github.com/marcusquinn/ecommerce-order-history-csv-download-mcp-core) - Shared core (future)
