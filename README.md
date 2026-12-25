# Global Tax, FX & SLA MCP

Remote [Model Context Protocol](https://modelcontextprotocol.io) server for cross-border billing, checkout and SLA workflows.

Calculate **VAT / GST / US sales tax** (with B2B reverse charge), validate **VAT and business tax IDs** (with live EU VIES), convert **30+ currencies with live ECB reference rates**, compute **holiday-aware business days and SLA due dates** across 57 countries, or get a one-shot **cross-border invoice quote** (tax + settlement FX + net-N payment due date). Works with Cursor, Claude Desktop, Windsurf, and Cline over Streamable HTTP.

- MCP endpoint: `https://global-tax-fx-mcp.minjae-nova.workers.dev/mcp`
- Official MCP Registry: `dev.workers.minjae-nova.global-tax-fx-mcp/global-tax-fx`
- Health: `https://global-tax-fx-mcp.minjae-nova.workers.dev/health`
- Production REST APIs: [RapidAPI provider profile](https://rapidapi.com/user/minjaenova)

## Install

### Cursor

Add to `~/.cursor/mcp.json` or the project `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "global-tax-fx": {
      "url": "https://global-tax-fx-mcp.minjae-nova.workers.dev/mcp"
    }
  }
}
```

### Claude Desktop

Claude Desktop supports remote servers through `mcp-remote`. Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "global-tax-fx": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://global-tax-fx-mcp.minjae-nova.workers.dev/mcp"]
    }
  }
}
```

### Windsurf

Add to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "global-tax-fx": {
      "serverUrl": "https://global-tax-fx-mcp.minjae-nova.workers.dev/mcp"
    }
  }
}
```

### Cline

In Cline MCP settings, add a remote server with transport **Streamable HTTP** and URL:

```
https://global-tax-fx-mcp.minjae-nova.workers.dev/mcp
```

```json
{
  "mcpServers": {
    "global-tax-fx": {
      "url": "https://global-tax-fx-mcp.minjae-nova.workers.dev/mcp",
      "type": "streamableHttp"
    }
  }
}
```

## Tools

| Tool | Arguments | What it returns |
| --- | --- | --- |
| `calculate_global_tax` | `seller_country`, `buyer_country` (required), `amount` or `line_items`, `buyer_state`, `buyer_type` (`b2c`/`b2b`), `buyer_vat_id`, `verify_vies`, `currency`, `tax_inclusive`, `product_category`, `supply_type`, `rate_basis`, `buyer_resale_certificate`, `above_oss_threshold`, `as_of` | VAT/GST/consumption tax for 160 jurisdictions, all 50 US states + DC and 13 Canadian provinces: applied rate, treatment (e.g. `reverse_charge`, `b2c_digital_destination`, `destination_sales_tax`), invoice note, place of supply, subtotal, tax, total, per-line breakdown, ISO 4217 minor-unit rounding |
| `validate_vat_number` | `vat_id` (required), `country`, `vies` (default true) | EU-27, Northern Ireland, UK, Switzerland, Norway, Australian ABN and Korean business registration numbers: normalized ID, ID type, expected format, format/checksum validity, live VIES status (`verified` / `invalid` / `unavailable`), overall validity, verification level |
| `convert_ecb_currency` | `from`, `to`, `amount` (required) | Live ECB euro reference-rate conversion across 30+ currencies: converted amount rounded to the target currency's minor unit, formatted amount, rate, inverse rate, rate date, staleness |
| `calculate_business_days_and_sla` | `country` (required); business-day mode: `start_date`, `days`, `region`, `weekend`, `exclude_holidays`, `roll`; SLA mode: `start_timestamp`, `sla_hours`, `timezone`, `work_start`, `work_end`, `sla_mode` | Business-day mode: target date/weekday after adding or subtracting N business days, skipped weekends and holidays, makeup workdays. SLA mode: exact due timestamp (local + UTC) after N business hours with IANA timezone, DST, working hours and holidays |
| `cross_border_invoice_quote` | tax arguments above, plus `target_currency`, `invoice_date` (default today), `payment_terms_days` (default 30), `payment_terms_basis` (`business_days`/`calendar_days`), `due_date_country` (default buyer), `due_date_region` | One quote with invoice tax, gross total converted to the settlement currency (when `target_currency` differs), and the net-N payment due date on the buyer's holiday calendar. Backends run in parallel; if one fails the quote is still returned with `status: "partial"` and the failed section marked unavailable |

Every tool response includes structured content plus an `upgrade` object linking to the [RapidAPI provider profile](https://rapidapi.com/user/minjaenova) for production REST access.

## Example

```bash
curl -sS https://global-tax-fx-mcp.minjae-nova.workers.dev/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"cross_border_invoice_quote","arguments":{"seller_country":"US","buyer_country":"DE","buyer_type":"b2b","buyer_vat_id":"DE811907980","amount":100,"currency":"EUR","product_category":"saas","target_currency":"KRW","invoice_date":"2026-12-24","payment_terms_days":30}}}'
```

Live result for this US seller -> German business SaaS invoice: `reverse_charge` (0% VAT, Article 196), total `100 EUR`, settlement `142752 KRW` at ECB rate `1427.52` (2026-12-24), net 30 business days due `2027-02-08` (skips Christmas, New Year and weekends).

A US -> German consumer quote for `100 EUR` SaaS applies German VAT 19% (total `119 EUR`, `127.27 USD`), and a US -> Korean consumer quote for `100 USD` applies Korean VAT 10% (total `110 USD`, `146823 KRW`).

## Production APIs on RapidAPI

| API | Where |
| --- | --- |
| Global VAT, GST, US Sales Tax & Live ECB FX Compliance API (RapidAPI #16) | [rapidapi.com/user/minjaenova](https://rapidapi.com/user/minjaenova) |
| Global Public Holidays, Business Days, Timezone & SLA Calculator API (RapidAPI #17) | [rapidapi.com/user/minjaenova](https://rapidapi.com/user/minjaenova) |

## Protocol

JSON-RPC 2.0 over Streamable HTTP on `POST /mcp`.

Supported methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`.

Other endpoints:

- `GET /health` (reports the status of both backend bindings)
- `GET /` landing JSON
- `GET /.well-known/mcp/server-card.json`
- `GET /.well-known/mcp-registry-auth`

The server is a Cloudflare Worker that calls two backend Workers through service bindings: `global-tax-fx-api` and `global-holidays-sla-api`.

Tax results are reference calculations for estimation and invoicing support and do not constitute tax advice. ECB reference rates are for information only.

## Development

```bash
npm test
```

## License

MIT
