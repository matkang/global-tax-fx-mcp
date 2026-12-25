import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { MCP_TOOLS, MCP_REGISTRY_AUTH_RECORD, addCalendarDays } from "../src/worker.js";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const taxB2B = {
  success: true, seller_country: "US", buyer_country: "DE", buyer_type: "b2b", product_category: "saas",
  buyer_vat: { input: "DE811907980", normalized: "DE811907980", syntax_valid: true, checksum_valid: true, country: "DE", matches_buyer_country: true },
  supply_type: "services", tax_regime: "VAT", applied_rate: 0, treatment: "reverse_charge",
  invoice_note: "Reverse charge: VAT to be accounted for by the recipient (Article 196).", currency: "EUR", currency_minor_units: 2,
  tax_inclusive: false, subtotal: 100, tax_amount: 0, total: 100, line_items: [], processing_ms: 0,
};
const taxKRB2C = {
  success: true, seller_country: "US", buyer_country: "KR", buyer_type: "b2c", product_category: "saas", buyer_vat: null,
  tax_regime: "VAT", applied_rate: 10, treatment: "b2c_digital_destination", invoice_note: "Digital services ...", currency: "USD",
  subtotal: 100, tax_amount: 10, total: 110, line_items: [], processing_ms: 0,
};
const vatOk = {
  success: true, input: "DE811907980", country: "DE", vat_number: "811907980", normalized: "DE811907980", id_type: "VAT identification number",
  format_valid: true, checksum_valid: true, syntax_valid: true, eu_vies_eligible: true, vies_status: "unavailable", valid: true,
  verification_level: "syntax_and_checksum_only", processing_ms: 5,
};
const fxEurKrw = {
  success: true, from: "EUR", to: "KRW", amount: 100, converted_amount: 142752, converted_amount_formatted: "142752",
  rate: 1427.52, inverse_rate: 0.0007005156, rate_date: "2026-12-24", stale: false, to_minor_units: 0, processing_ms: 3,
};
const fxUsdKrw = { ...fxEurKrw, from: "USD", amount: 110, converted_amount: 157000, converted_amount_formatted: "157000" };
const bdDE = {
  success: true, country: "DE", country_name: "Germany", weekend: ["Saturday", "Sunday"], holidays_excluded: true,
  start_date: "2026-12-24", days: 30, target_date: "2027-02-08", target_weekday: "Monday", skipped_weekends_count: 14,
  skipped_holidays_count: 2, calendar_days_elapsed: 46, processing_ms: 0,
};
const slaKR = {
  success: true, country: "KR", timezone: "Asia/Seoul", mode: "business_hours", sla_hours: 8,
  due_local: "2026-09-28T15:00:00+09:00", due_utc: "2026-09-28T06:00:00Z", due_date_is_business_day: true, processing_ms: 0,
};

function mockEnv(overrides = {}) {
  const calls = [];
  const handler = (binding) => ({
    async fetch(request) {
      const url = new URL(request.url);
      let body = null;
      if (request.method === "POST") body = await request.json();
      calls.push({ binding, method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
      const o = overrides[binding];
      if (typeof o === "function") return o(url, body, request);
      if (o === "throw") throw new Error("binding exploded");
      if (o === "500") return json({ success: false, error: { code: "internal", message: "boom" } }, 500);
      if (url.pathname === "/health") return json({ success: true, status: "ok" });
      if (binding === "TAX_FX_API") {
        if (url.pathname === "/v1/tax/calculate") {
          if (body && body.buyer_country === "ZZ") return json({ success: false, error: { code: "unsupported_country", message: "Unsupported country: ZZ" } }, 400);
          if (body && body.buyer_country === "KR") return json(taxKRB2C);
          return json(taxB2B);
        }
        if (url.pathname === "/v1/tax/validate-vat") return json(vatOk);
        if (url.pathname === "/v1/fx/convert") {
          const from = url.searchParams.get("from");
          if (url.searchParams.get("to") === "XXX") return json({ success: false, error: { code: "unsupported_currency", message: "Unsupported currency: XXX" } }, 400);
          return json(from === "USD" ? fxUsdKrw : fxEurKrw);
        }
      }
      if (binding === "HOLIDAYS_SLA_API") {
        if (url.pathname === "/v1/business-days/add") return json(bdDE);
        if (url.pathname === "/v1/sla/due-date") return json(slaKR);
      }
      return json({ error: "not found" }, 404);
    },
  });
  const env = { calls };
  if (overrides.TAX_FX_API !== "unbound") env.TAX_FX_API = handler("TAX_FX_API");
  if (overrides.HOLIDAYS_SLA_API !== "unbound") env.HOLIDAYS_SLA_API = handler("HOLIDAYS_SLA_API");
  return env;
}

let nextId = 1;
async function rpc(env, method, params, extra = {}) {
  const res = await worker.fetch(
    new Request("https://mcp.test/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params, ...extra }) }),
    env
  );
  return { status: res.status, body: await res.json() };
}
async function call(env, name, args) {
  const r = await rpc(env, "tools/call", { name, arguments: args });
  return { status: r.status, result: r.body.result, error: r.body.error, sc: r.body.result && r.body.result.structuredContent };
}

test("initialize returns protocol version, tools capability and server info", async () => {
  const r = await rpc(mockEnv(), "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.protocolVersion, "2025-06-18");
  assert.deepEqual(r.body.result.capabilities, { tools: { listChanged: false } });
  assert.equal(r.body.result.serverInfo.name, "global-tax-fx-mcp");
  assert.equal(r.body.result.serverInfo.version, "1.0.0");
});

test("ping returns empty result", async () => {
  const r = await rpc(mockEnv(), "ping", {});
  assert.deepEqual(r.body.result, {});
});

test("notifications/initialized returns 202 with no body", async () => {
  const res = await worker.fetch(new Request("https://mcp.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }), mockEnv());
  assert.equal(res.status, 202);
});

test("tools/list exposes exactly the 5 tools with object input schemas", async () => {
  const r = await rpc(mockEnv(), "tools/list", {});
  const names = r.body.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["calculate_global_tax", "validate_vat_number", "convert_ecb_currency", "calculate_business_days_and_sla", "cross_border_invoice_quote"]);
  for (const t of r.body.result.tools) {
    assert.equal(t.inputSchema.type, "object");
    assert.ok(t.description.length > 50);
    assert.equal(t.annotations.readOnlyHint, true);
  }
  assert.equal(MCP_TOOLS.length, 5);
});

test("unknown method returns -32601", async () => {
  const r = await rpc(mockEnv(), "resources/list", {});
  assert.equal(r.body.error.code, -32601);
});

test("invalid JSON returns parse error -32700", async () => {
  const res = await worker.fetch(new Request("https://mcp.test/mcp", { method: "POST", body: "{nope" }), mockEnv());
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, -32700);
});

test("batch requests return an array of responses", async () => {
  const res = await worker.fetch(new Request("https://mcp.test/mcp", { method: "POST", body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]) }), mockEnv());
  const body = await res.json();
  assert.equal(body.length, 2);
  assert.equal(body[1].result.tools.length, 5);
});

test("GET /mcp returns 405", async () => {
  const res = await worker.fetch(new Request("https://mcp.test/mcp"), mockEnv());
  assert.equal(res.status, 405);
});

test("GET /health reports ok when both bindings are healthy", async () => {
  const res = await worker.fetch(new Request("https://mcp.test/health"), mockEnv());
  const b = await res.json();
  assert.equal(b.status, "ok");
  assert.equal(b.service, "global-tax-fx-mcp");
  assert.deepEqual(b.upstreams, { global_tax_fx_api: "ok", global_holidays_sla_api: "ok" });
  assert.equal(b.tools.length, 5);
  assert.equal(b.registry_name, "dev.workers.minjae-nova.global-tax-fx-mcp/global-tax-fx");
});

test("GET /health reports degraded when a binding is missing", async () => {
  const res = await worker.fetch(new Request("https://mcp.test/health"), mockEnv({ HOLIDAYS_SLA_API: "unbound" }));
  const b = await res.json();
  assert.equal(b.status, "degraded");
  assert.equal(b.upstreams.global_holidays_sla_api, "unbound");
});

test("registry auth record is served as plain text", async () => {
  const res = await worker.fetch(new Request("https://mcp.test/.well-known/mcp-registry-auth"), mockEnv());
  assert.equal(res.status, 200);
  assert.equal(await res.text(), MCP_REGISTRY_AUTH_RECORD);
  assert.match(MCP_REGISTRY_AUTH_RECORD, /^v=MCPv1; k=ed25519; p=/);
});

test("landing page and server card are served; unknown path is 404", async () => {
  const root = await (await worker.fetch(new Request("https://mcp.test/"), mockEnv())).json();
  assert.equal(root.endpoints.mcp, "https://global-tax-fx-mcp.minjae-nova.workers.dev/mcp");
  const card = await (await worker.fetch(new Request("https://mcp.test/.well-known/mcp/server-card.json"), mockEnv())).json();
  assert.equal(card.tools.length, 5);
  const nf = await worker.fetch(new Request("https://mcp.test/nope"), mockEnv());
  assert.equal(nf.status, 404);
});

test("OPTIONS preflight returns CORS headers", async () => {
  const res = await worker.fetch(new Request("https://mcp.test/mcp", { method: "OPTIONS" }), mockEnv());
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
});

test("calculate_global_tax posts the exact body to POST /v1/tax/calculate", async () => {
  const env = mockEnv();
  const r = await call(env, "calculate_global_tax", { seller_country: "us", buyer_country: "de", buyer_type: "B2B", buyer_vat_id: "DE811907980", amount: 100, currency: "eur", product_category: "saas", verify_vies: true });
  assert.equal(r.result.isError, false);
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].binding, "TAX_FX_API");
  assert.equal(env.calls[0].method, "POST");
  assert.equal(env.calls[0].path, "/v1/tax/calculate");
  assert.deepEqual(env.calls[0].body, { seller_country: "US", buyer_country: "DE", buyer_type: "b2b", buyer_vat_id: "DE811907980", currency: "EUR", amount: 100, product_category: "saas", verify_vies: true });
  assert.equal(r.sc.treatment, "reverse_charge");
  assert.equal(r.sc.total, 100);
  assert.equal(r.sc.success, undefined);
  assert.equal(r.sc.upgrade.provider_profile, "https://rapidapi.com/user/minjaenova");
  assert.deepEqual(JSON.parse(r.result.content[0].text), r.sc);
});

test("calculate_global_tax forwards line items and optional flags", async () => {
  const env = mockEnv();
  const r = await call(env, "calculate_global_tax", {
    seller_country: "DE", buyer_country: "DE", currency: "EUR", tax_inclusive: false,
    line_items: [{ description: "Pro plan", quantity: 3, unit_amount: 19.99, product_category: "saas" }, { unit_amount: 10, product_category: "books" }],
    supply_type: "services", as_of: "2027-01-02",
  });
  assert.equal(r.result.isError, false);
  assert.deepEqual(env.calls[0].body.line_items, [{ unit_amount: 19.99, quantity: 3, description: "Pro plan", product_category: "saas" }, { unit_amount: 10, product_category: "books" }]);
  assert.equal(env.calls[0].body.as_of, "2027-01-02");
  assert.equal(env.calls[0].body.amount, undefined);
});

test("calculate_global_tax rejects missing countries, missing amount, both amount and lines, bad codes", async () => {
  const env = mockEnv();
  for (const args of [
    { buyer_country: "DE", amount: 10 },
    { seller_country: "US", amount: 10 },
    { seller_country: "US", buyer_country: "DE" },
    { seller_country: "US", buyer_country: "DE", amount: 10, line_items: [{ unit_amount: 1 }] },
    { seller_country: "USA", buyer_country: "DE", amount: 10 },
    { seller_country: "US", buyer_country: "DE", amount: -5 },
    { seller_country: "US", buyer_country: "DE", amount: "abc" },
    { seller_country: "US", buyer_country: "DE", amount: 10, currency: "EURO" },
    { seller_country: "US", buyer_country: "DE", amount: 10, product_category: "luxury" },
    { seller_country: "US", buyer_country: "DE", amount: 10, buyer_type: "b2x" },
    { seller_country: "US", buyer_country: "DE", amount: 10, as_of: "2026-02-30" },
    { seller_country: "US", buyer_country: "DE", line_items: [{ quantity: 2 }] },
  ]) {
    const r = await call(env, "calculate_global_tax", args);
    assert.equal(r.result.isError, true, JSON.stringify(args));
    assert.match(r.result.content[0].text, /Invalid arguments/);
  }
  assert.equal(env.calls.length, 0);
});

test("calculate_global_tax surfaces upstream validation errors", async () => {
  const r = await call(mockEnv(), "calculate_global_tax", { seller_country: "US", buyer_country: "ZZ", amount: 10 });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /Unsupported country: ZZ/);
});

test("validate_vat_number calls GET /v1/tax/validate-vat with vat_id, country and vies", async () => {
  const env = mockEnv();
  const r = await call(env, "validate_vat_number", { vat_id: "DE811907980", vies: false });
  assert.equal(r.result.isError, false);
  assert.equal(env.calls[0].method, "GET");
  assert.equal(env.calls[0].path, "/v1/tax/validate-vat");
  assert.deepEqual(env.calls[0].query, { vat_id: "DE811907980", vies: "false" });
  assert.equal(r.sc.valid, true);
  assert.equal(r.sc.normalized, "DE811907980");
  const r2 = await call(env, "validate_vat_number", { vat_number: "123-45-67890", country: "kr" });
  assert.equal(r2.result.isError, false);
  assert.deepEqual(env.calls[1].query, { vat_id: "123-45-67890", country: "KR" });
});

test("validate_vat_number rejects missing or malformed vat_id", async () => {
  const env = mockEnv();
  assert.equal((await call(env, "validate_vat_number", {})).result.isError, true);
  assert.equal((await call(env, "validate_vat_number", { vat_id: "<script>" })).result.isError, true);
  assert.equal((await call(env, "validate_vat_number", { vat_id: "DE811907980", country: "DEU" })).result.isError, true);
  assert.equal(env.calls.length, 0);
});

test("convert_ecb_currency calls GET /v1/fx/convert", async () => {
  const env = mockEnv();
  const r = await call(env, "convert_ecb_currency", { from: "eur", to: "krw", amount: 100 });
  assert.equal(r.result.isError, false);
  assert.equal(env.calls[0].path, "/v1/fx/convert");
  assert.deepEqual(env.calls[0].query, { from: "EUR", to: "KRW", amount: "100" });
  assert.equal(r.sc.converted_amount, 142752);
  assert.equal(r.sc.rate_date, "2026-12-24");
});

test("convert_ecb_currency validates inputs and surfaces unsupported currency", async () => {
  const env = mockEnv();
  assert.equal((await call(env, "convert_ecb_currency", { to: "KRW", amount: 1 })).result.isError, true);
  assert.equal((await call(env, "convert_ecb_currency", { from: "EUR", amount: 1 })).result.isError, true);
  assert.equal((await call(env, "convert_ecb_currency", { from: "EUR", to: "KRW" })).result.isError, true);
  assert.equal((await call(env, "convert_ecb_currency", { from: "EU", to: "KRW", amount: 1 })).result.isError, true);
  assert.equal(env.calls.length, 0);
  const bad = await call(env, "convert_ecb_currency", { from: "EUR", to: "XXX", amount: 1 });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /Unsupported currency/);
});

test("calculate_business_days_and_sla business-day mode calls GET /v1/business-days/add", async () => {
  const env = mockEnv();
  const r = await call(env, "calculate_business_days_and_sla", { country: "de", start_date: "2026-12-24", days: 30, region: "de-by", exclude_holidays: true });
  assert.equal(r.result.isError, false);
  assert.equal(env.calls[0].binding, "HOLIDAYS_SLA_API");
  assert.equal(env.calls[0].path, "/v1/business-days/add");
  assert.deepEqual(env.calls[0].query, { country: "DE", start_date: "2026-12-24", days: "30", region: "DE-BY", exclude_holidays: "true" });
  assert.equal(r.sc.mode, "business_days");
  assert.equal(r.sc.target_date, "2027-02-08");
});

test("calculate_business_days_and_sla supports negative days and roll", async () => {
  const env = mockEnv();
  const r = await call(env, "calculate_business_days_and_sla", { country: "SA", start_date: "2026-12-26", days: 0, roll: "backward", weekend: "fri,sat" });
  assert.equal(r.result.isError, false);
  assert.deepEqual(env.calls[0].query, { country: "SA", start_date: "2026-12-26", days: "0", weekend: "fri,sat", roll: "backward" });
});

test("calculate_business_days_and_sla SLA mode posts to POST /v1/sla/due-date", async () => {
  const env = mockEnv();
  const r = await call(env, "calculate_business_days_and_sla", { country: "KR", timezone: "Asia/Seoul", start_timestamp: "2026-09-23T16:00:00", sla_hours: 8, work_start: "09:00", work_end: "18:00", sla_mode: "business_hours" });
  assert.equal(r.result.isError, false);
  assert.equal(env.calls[0].method, "POST");
  assert.equal(env.calls[0].path, "/v1/sla/due-date");
  assert.deepEqual(env.calls[0].body, { country: "KR", start_timestamp: "2026-09-23T16:00:00", sla_hours: 8, timezone: "Asia/Seoul", work_start: "09:00", work_end: "18:00", mode: "business_hours" });
  assert.equal(r.sc.mode, "sla");
  assert.equal(r.sc.due_local, "2026-09-28T15:00:00+09:00");
});

test("calculate_business_days_and_sla validates required fields per mode", async () => {
  const env = mockEnv();
  assert.equal((await call(env, "calculate_business_days_and_sla", {})).result.isError, true);
  assert.equal((await call(env, "calculate_business_days_and_sla", { country: "DE", days: 3 })).result.isError, true);
  assert.equal((await call(env, "calculate_business_days_and_sla", { country: "DE", start_date: "2026-12-24" })).result.isError, true);
  assert.equal((await call(env, "calculate_business_days_and_sla", { country: "DE", start_date: "2026-12-24", days: 1.5 })).result.isError, true);
  assert.equal((await call(env, "calculate_business_days_and_sla", { country: "DE", start_date: "24/12/2026", days: 1 })).result.isError, true);
  assert.equal((await call(env, "calculate_business_days_and_sla", { country: "KR", start_timestamp: "2026-09-23T16:00:00" })).result.isError, true);
  assert.equal((await call(env, "calculate_business_days_and_sla", { country: "KR", start_timestamp: "yesterday", sla_hours: 2 })).result.isError, true);
  assert.equal((await call(env, "calculate_business_days_and_sla", { country: "KR", start_timestamp: "2026-09-23T16:00:00", sla_hours: 2, work_start: "9am" })).result.isError, true);
  assert.equal((await call(env, "calculate_business_days_and_sla", { country: "KR", mode: "weekly" })).result.isError, true);
  assert.equal(env.calls.length, 0);
});

test("cross_border_invoice_quote US->DE B2B: reverse charge, EUR->KRW settlement, net-30 due date", async () => {
  const env = mockEnv();
  const r = await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "DE", buyer_type: "b2b", buyer_vat_id: "DE811907980", amount: 100, currency: "EUR", product_category: "saas", target_currency: "KRW", invoice_date: "2026-12-24", payment_terms_days: 30 });
  assert.equal(r.result.isError, false);
  const s = r.sc;
  assert.equal(s.status, "complete");
  assert.equal(s.sections_ok, 3);
  assert.equal(s.sections_requested, 3);
  assert.deepEqual(s.unavailable_sections, []);
  assert.equal(s.summary.reverse_charge, true);
  assert.equal(s.summary.total, 100);
  assert.equal(s.summary.settlement_currency, "KRW");
  assert.equal(s.summary.settlement_total, 142752);
  assert.equal(s.summary.payment_due_date, "2027-02-08");
  assert.equal(s.summary.payment_terms, "net 30 business days");
  const taxCall = env.calls.find((c) => c.path === "/v1/tax/calculate");
  assert.equal(taxCall.body.buyer_vat_id, "DE811907980");
  const bdCall = env.calls.find((c) => c.path === "/v1/business-days/add");
  assert.deepEqual(bdCall.query, { country: "DE", start_date: "2026-12-24", days: "30" });
  const fxCall = env.calls.find((c) => c.path === "/v1/fx/convert");
  assert.deepEqual(fxCall.query, { from: "EUR", to: "KRW", amount: "100" });
  assert.equal(s.upgrade.apis.length, 2);
});

test("cross_border_invoice_quote skips FX when target_currency is absent or equal", async () => {
  const env = mockEnv();
  const r = await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "KR", amount: 100, currency: "USD", invoice_date: "2026-12-24" });
  assert.equal(r.sc.status, "complete");
  assert.equal(r.sc.sections.fx.skipped, true);
  assert.equal(r.sc.sections_requested, 2);
  assert.equal(r.sc.summary.settlement_total, 110);
  assert.equal(env.calls.some((c) => c.path === "/v1/fx/convert"), false);
  const r2 = await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "KR", amount: 100, currency: "USD", target_currency: "usd", invoice_date: "2026-12-24" });
  assert.equal(r2.sc.sections.fx.skipped, true);
});

test("cross_border_invoice_quote converts USD total for US->KR B2C with target KRW", async () => {
  const env = mockEnv();
  const r = await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "KR", amount: 100, currency: "USD", target_currency: "KRW", invoice_date: "2026-12-24", payment_terms_days: 14 });
  assert.equal(r.sc.summary.tax_amount, 10);
  assert.equal(r.sc.summary.settlement_total, 157000);
  const fxCall = env.calls.find((c) => c.path === "/v1/fx/convert");
  assert.deepEqual(fxCall.query, { from: "USD", to: "KRW", amount: "110" });
  const bdCall = env.calls.find((c) => c.path === "/v1/business-days/add");
  assert.equal(bdCall.query.country, "KR");
  assert.equal(bdCall.query.days, "14");
});

test("cross_border_invoice_quote calendar-day terms add days then roll forward", async () => {
  const env = mockEnv();
  const r = await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "DE", amount: 100, invoice_date: "2026-12-24", payment_terms_days: 30, payment_terms_basis: "calendar_days", due_date_country: "de", due_date_region: "DE-BY" });
  assert.equal(r.result.isError, false);
  const bdCall = env.calls.find((c) => c.path === "/v1/business-days/add");
  assert.deepEqual(bdCall.query, { country: "DE", start_date: "2027-01-23", days: "0", region: "DE-BY", roll: "forward" });
  assert.equal(r.sc.summary.payment_terms, "net 30 calendar days");
  assert.equal(addCalendarDays("2026-12-31", 1), "2027-01-01");
});

test("cross_border_invoice_quote defaults invoice_date to today and terms to net 30", async () => {
  const env = mockEnv();
  const r = await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "DE", amount: 50 });
  assert.equal(r.result.isError, false);
  const bdCall = env.calls.find((c) => c.path === "/v1/business-days/add");
  assert.equal(bdCall.query.start_date, new Date().toISOString().slice(0, 10));
  assert.equal(bdCall.query.days, "30");
});

test("cross_border_invoice_quote partial failure: holidays backend down", async () => {
  const env = mockEnv({ HOLIDAYS_SLA_API: "500" });
  const r = await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "DE", buyer_type: "b2b", buyer_vat_id: "DE811907980", amount: 100, currency: "EUR", target_currency: "KRW", invoice_date: "2026-12-24" });
  assert.equal(r.result.isError, false);
  assert.equal(r.sc.status, "partial");
  assert.deepEqual(r.sc.unavailable_sections, ["payment_due_date"]);
  assert.equal(r.sc.sections.payment_due_date.ok, false);
  assert.match(r.sc.sections.payment_due_date.error, /boom/);
  assert.equal(r.sc.summary.total, 100);
  assert.equal(r.sc.summary.settlement_total, 142752);
  assert.equal(r.sc.summary.payment_due_date, null);
});

test("cross_border_invoice_quote partial failure: tax backend throws, FX skipped, due date kept", async () => {
  const env = mockEnv({ TAX_FX_API: "throw" });
  const r = await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "DE", amount: 100, currency: "EUR", target_currency: "KRW", invoice_date: "2026-12-24" });
  assert.equal(r.result.isError, false);
  assert.equal(r.sc.status, "partial");
  assert.deepEqual(r.sc.unavailable_sections, ["tax", "fx"]);
  assert.equal(r.sc.sections_ok, 1);
  assert.equal(r.sc.sections.fx.skipped, true);
  assert.equal(r.sc.summary.payment_due_date, "2027-02-08");
  assert.equal(env.calls.some((c) => c.path === "/v1/fx/convert"), false);
});

test("cross_border_invoice_quote partial failure: FX conversion fails", async () => {
  const env = mockEnv();
  const r = await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "DE", amount: 100, currency: "EUR", target_currency: "XXX", invoice_date: "2026-12-24" });
  assert.equal(r.result.isError, false);
  assert.equal(r.sc.status, "partial");
  assert.deepEqual(r.sc.unavailable_sections, ["fx"]);
  assert.match(r.sc.sections.fx.error, /Unsupported currency/);
  assert.equal(r.sc.summary.settlement_total, null);
});

test("cross_border_invoice_quote fails only when every section fails", async () => {
  const env = mockEnv({ TAX_FX_API: "500", HOLIDAYS_SLA_API: "throw" });
  const r = await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "DE", amount: 100, invoice_date: "2026-12-24" });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /every requested section failed/);
});

test("cross_border_invoice_quote validates inputs before calling backends", async () => {
  const env = mockEnv();
  assert.equal((await call(env, "cross_border_invoice_quote", { seller_country: "US" })).result.isError, true);
  assert.equal((await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "DE", amount: 1, payment_terms_days: -1 })).result.isError, true);
  assert.equal((await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "DE", amount: 1, payment_terms_days: 400 })).result.isError, true);
  assert.equal((await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "DE", amount: 1, target_currency: "WON" + "X" })).result.isError, true);
  assert.equal((await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "DE", amount: 1, invoice_date: "2026-13-01" })).result.isError, true);
  assert.equal((await call(env, "cross_border_invoice_quote", { seller_country: "US", buyer_country: "DE", amount: 1, payment_terms_basis: "weeks" })).result.isError, true);
  assert.equal(env.calls.length, 0);
});

test("unknown tool returns isError", async () => {
  const r = await call(mockEnv(), "make_coffee", {});
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /Unknown tool/);
});

test("non-object arguments return isError", async () => {
  const r = await call(mockEnv(), "convert_ecb_currency", [1, 2]);
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /expected an object/);
});

test("unbound service binding returns a clear error", async () => {
  const r = await call(mockEnv({ TAX_FX_API: "unbound" }), "convert_ecb_currency", { from: "USD", to: "EUR", amount: 1 });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /not bound/);
});
