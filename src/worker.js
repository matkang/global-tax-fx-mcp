// Global Tax, VAT/GST, Live ECB FX & Business-Day SLA — Remote MCP Server
// Streamable HTTP (JSON-RPC 2.0). Aggregates two live Cloudflare Workers through service bindings:
//   TAX_FX_API       -> global-tax-fx-api        (POST /v1/tax/calculate, GET /v1/tax/validate-vat, GET /v1/fx/convert)
//   HOLIDAYS_SLA_API -> global-holidays-sla-api  (GET /v1/business-days/add, POST /v1/sla/due-date)

export const SERVICE_NAME = "global-tax-fx-mcp";
export const SERVICE_VERSION = "1.0.0";
export const REGISTRY_NAME = "dev.workers.minjae-nova.global-tax-fx-mcp/global-tax-fx";
export const PUBLIC_BASE = "https://global-tax-fx-mcp.minjae-nova.workers.dev";
export const GITHUB_URL = "https://github.com/matkang/global-tax-fx-mcp";
export const RAPIDAPI_PROVIDER_URL = "https://rapidapi.com/user/minjaenova";

export const RAPIDAPI = {
  tax_fx: {
    listing: "RapidAPI #16",
    product: "Global VAT, GST, US Sales Tax & Live ECB FX Compliance API",
    service: "global-tax-fx-api",
    public_url: "https://global-tax-fx-api.minjae-nova.workers.dev",
  },
  holidays_sla: {
    listing: "RapidAPI #17",
    product: "Global Public Holidays, Business Days, Timezone & SLA Calculator API",
    service: "global-holidays-sla-api",
    public_url: "https://global-holidays-sla-api.minjae-nova.workers.dev",
  },
};

// Public key proof record for Official MCP Registry HTTP authentication (public key only).
export const MCP_REGISTRY_AUTH_RECORD = "v=MCPv1; k=ed25519; p=8d/RRhzCNnBCcQCTHkc9OGlrx4t2WPIIEPxlRbUJRYM=\n";

const DISCLAIMER =
  "Tax rates are reference rates for estimation and invoicing support (as of December 2026) and do not constitute tax advice. ECB reference rates are for information only. Holiday calendars cover 2025-2030.";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Accept",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

const CATEGORIES = ["standard", "digital", "saas", "books", "food", "reduced"];

function upgradeFor(keys) {
  const list = (Array.isArray(keys) ? keys : [keys]).map((k) => RAPIDAPI[k]);
  return {
    message:
      "This MCP server is for interactive tax, FX and SLA checks. For high-volume or production REST access, use the matching APIs from the RapidAPI provider profile.",
    provider_profile: RAPIDAPI_PROVIDER_URL,
    apis: list.map((p) => ({ listing: p.listing, product: p.product, provider_profile: RAPIDAPI_PROVIDER_URL })),
  };
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS, ...extraHeaders },
  });
}

function rpcError(id, code, message, status = 200) {
  return jsonResponse({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, status);
}

class ToolError extends Error {
  constructor(message) {
    super(message);
    this.name = "ToolError";
  }
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const countrySchema = (desc) => ({ type: "string", pattern: "^[A-Za-z]{2}$", description: desc });
const currencySchema = (desc) => ({ type: "string", pattern: "^[A-Za-z]{3}$", description: desc });
const dateSchema = (desc) => ({ type: "string", format: "date", description: desc });

const lineItemsSchema = {
  type: "array",
  maxItems: 100,
  description:
    "Itemized invoice lines (alternative to amount). Each line is rounded individually to the currency minor unit.",
  items: {
    type: "object",
    properties: {
      description: { type: "string" },
      quantity: { type: "number", description: "Default 1" },
      unit_amount: { type: "number" },
      product_category: { type: "string", enum: CATEGORIES, description: "Optional per-line category override." },
    },
    required: ["unit_amount"],
  },
};

const taxProps = {
  seller_country: countrySchema("ISO 3166-1 alpha-2 country of the seller, e.g. US, FR, KR (UK/GB and EL/GR accepted)."),
  buyer_country: countrySchema("ISO 3166-1 alpha-2 country of the buyer (place of taxation for B2C digital services), e.g. DE, KR, US."),
  buyer_state: { type: "string", maxLength: 40, description: "US state (2-letter USPS code or name) or Canadian province code. Required for US buyers, e.g. CA, NY, TX." },
  buyer_type: { type: "string", enum: ["b2c", "b2b"], default: "b2c", description: "b2c (consumer, default) or b2b (business)." },
  buyer_vat_id: { type: "string", maxLength: 40, description: 'Buyer VAT / tax ID, e.g. "DE811907980". Required for cross-border B2B reverse charge.' },
  verify_vies: { type: "boolean", default: false, description: "Confirm EU VAT IDs against the live EU VIES service. If VIES reports invalid, reverse charge is not applied." },
  currency: { ...currencySchema("ISO 4217 invoice currency. Controls minor-unit rounding (0 decimals KRW/JPY, 2 USD/EUR, 3 KWD/BHD). Default USD."), default: "USD" },
  amount: { type: "number", description: "Invoice or checkout amount. Use either amount or line_items." },
  line_items: lineItemsSchema,
  tax_inclusive: { type: "boolean", default: false, description: "true if amount already includes tax (tax is extracted)." },
  product_category: { type: "string", enum: CATEGORIES, default: "standard", description: "Product category." },
  supply_type: { type: "string", enum: ["goods", "services"], description: "goods or services. Defaults to services, except books/food which default to goods." },
  rate_basis: { type: "string", enum: ["combined", "state"], default: "combined", description: "US only: combined = average combined state + local rate (default); state = statewide base rate." },
  buyer_resale_certificate: { type: "boolean", default: false, description: "US B2B: buyer provided a resale/exemption certificate (sale for resale, 0%)." },
  above_oss_threshold: { type: "boolean", default: true, description: "EU intra-EU B2C distance sales of goods: false applies the seller's origin rate (below EUR 10,000 EU-wide)." },
  as_of: dateSchema("Optional ISO date to evaluate date-dependent rules (e.g. California SaaS from 2027-01-01)."),
};

export const MCP_TOOLS = [
  {
    name: "calculate_global_tax",
    title: "Calculate VAT, GST or US sales tax",
    description:
      "Calculate VAT/GST/consumption tax or US/Canadian sales tax for an invoice or checkout between any of 160 jurisdictions. Applies cross-border B2B reverse charge (EU Article 196) with VAT syntax/checksum and optional live VIES verification, B2C digital-services destination taxation, EU OSS distance sales, exports, US state + average local sales tax (all 50 states + DC, SaaS/digital taxability), Canadian GST/HST/PST/QST, tax-inclusive and tax-exclusive math, line items, and ISO 4217 minor-unit rounding. Returns applied rate, treatment, invoice note, subtotal, tax amount, total and per-line breakdown.",
    inputSchema: { type: "object", properties: taxProps, required: ["seller_country", "buyer_country"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "validate_vat_number",
    title: "Validate a VAT or business tax ID",
    description:
      "Validate EU-27, Northern Ireland, UK, Switzerland, Norway, Australian ABN and Korean business registration numbers with real format and checksum rules, plus an optional live European Commission VIES lookup (vies_status: verified | invalid | unavailable). Returns normalized ID, ID type, expected format, format/checksum validity, overall validity and verification level.",
    inputSchema: {
      type: "object",
      properties: {
        vat_id: { type: "string", minLength: 2, maxLength: 40, description: 'VAT or tax ID, with or without country prefix, e.g. "IE6388047V", "DE811907980", "123-45-67890". Spaces, dots and dashes are ignored.' },
        country: countrySchema("Optional country hint for IDs without a prefix, e.g. KR, AU."),
        vies: { type: "boolean", default: true, description: "Set false to skip the live EU VIES lookup (syntax and checksum only)." },
      },
      required: ["vat_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "convert_ecb_currency",
    title: "Convert currency with live ECB rates",
    description:
      "Convert an amount between 30+ currencies using the official live European Central Bank euro foreign exchange reference rates. Returns the converted amount rounded half-away-from-zero to the ISO 4217 minor unit of the target currency, formatted amount, rate, inverse rate, ECB rate date and staleness flag.",
    inputSchema: {
      type: "object",
      properties: {
        from: currencySchema('Source ISO 4217 currency, e.g. "USD".'),
        to: currencySchema('Target ISO 4217 currency, e.g. "KRW".'),
        amount: { type: "number", description: "Amount to convert (non-negative)." },
      },
      required: ["from", "to", "amount"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "calculate_business_days_and_sla",
    title: "Business days and SLA due dates",
    description:
      "Holiday-aware business-day arithmetic and SLA due dates across 57 countries (2025-2030), including country-specific weekends (Fri-Sat for SA/IL/EG), substitute holidays, regional holidays and makeup working days. Business-day mode (default): add or subtract N business days from start_date (days=0 rolls to a business day) and list skipped weekends/holidays. SLA mode (when sla_hours or start_timestamp is given): compute the exact due timestamp after N business hours (or elapsed hours) in an IANA timezone with DST handling, working hours and holidays.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["business_days", "sla"], description: "Optional explicit mode. Default: sla when sla_hours or start_timestamp is provided, otherwise business_days." },
        country: countrySchema("ISO 3166-1 alpha-2 country code (UK accepted as alias of GB)."),
        region: { type: "string", maxLength: 10, description: "Optional subdivision code, e.g. US-CA, GB-SCT, DE-BY, CA-ON." },
        exclude_holidays: { type: "boolean", default: true, description: "Treat public/bank holidays as non-working days (default true)." },
        start_date: dateSchema("Business-day mode: start date YYYY-MM-DD (2025-01-01 .. 2030-12-31)."),
        days: { type: "integer", minimum: -2000, maximum: 2000, description: "Business-day mode: business days to add; negative subtracts; 0 rolls to a business day." },
        weekend: { type: "string", maxLength: 60, description: "Business-day mode: weekend override, comma-separated weekday names, e.g. fri,sat." },
        roll: { type: "string", enum: ["forward", "backward"], default: "forward", description: "Business-day mode: for days=0, direction to roll when start is not a business day." },
        start_timestamp: { type: "string", maxLength: 40, description: "SLA mode: ISO-8601 start timestamp, e.g. 2026-09-23T16:00:00 (local time in timezone if no offset)." },
        sla_hours: { type: "number", minimum: 0, maximum: 100000, description: "SLA mode: SLA duration in hours." },
        timezone: { type: "string", maxLength: 64, description: "SLA mode: IANA timezone, e.g. Asia/Seoul, Europe/Berlin (default: country's default)." },
        work_start: { type: "string", description: "SLA mode: working day start HH:MM (default 09:00)." },
        work_end: { type: "string", description: "SLA mode: working day end HH:MM (default 18:00)." },
        sla_mode: { type: "string", enum: ["business_hours", "elapsed"], description: "SLA mode: count business hours (default) or elapsed clock hours." },
      },
      required: ["country"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "cross_border_invoice_quote",
    title: "Cross-border invoice quote: tax, FX settlement and payment due date",
    description:
      "One-shot cross-border invoice quote for AI billing and checkout agents. Calculates the invoice tax (VAT/GST/sales tax, B2B reverse charge), converts the gross total into a target settlement currency with live ECB rates when target_currency differs, and computes the net-N business-day payment due date in the buyer's country (holiday- and weekend-aware). Backends run in parallel; if one fails the quote is still returned with that section marked unavailable (status partial).",
    inputSchema: {
      type: "object",
      properties: {
        ...taxProps,
        target_currency: currencySchema("Optional settlement currency. When it differs from currency, the gross total is converted with live ECB rates."),
        invoice_date: dateSchema("Invoice issue date YYYY-MM-DD used as the start for payment terms (default: today, UTC)."),
        payment_terms_days: { type: "integer", minimum: 0, maximum: 365, default: 30, description: "Net-N payment terms in business days in the buyer's country (default 30)." },
        payment_terms_basis: { type: "string", enum: ["business_days", "calendar_days"], default: "business_days", description: "Count payment terms in business days (default) or calendar days rolled to the next business day." },
        due_date_country: countrySchema("Country whose holiday calendar governs the payment due date (default: buyer_country)."),
        due_date_region: { type: "string", maxLength: 10, description: "Optional subdivision for the due-date calendar, e.g. US-CA, DE-BY." },
      },
      required: ["seller_country", "buyer_country"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
];

// ---------------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------------

function asObject(args) {
  if (args == null) return {};
  if (typeof args !== "object" || Array.isArray(args)) throw new ToolError("Invalid arguments: expected an object.");
  return args;
}

function pick(args, keys) {
  for (const k of keys) {
    if (args[k] != null && args[k] !== "") return args[k];
  }
  return undefined;
}

function optString(args, keys, label, maxLen = 300) {
  const v = pick(args, keys);
  if (v === undefined) return undefined;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v !== "string") throw new ToolError("Invalid arguments: '" + label + "' must be a string.");
  const s = v.trim();
  if (!s) return undefined;
  if (s.length > maxLen) throw new ToolError("Invalid arguments: '" + label + "' is too long (max " + maxLen + " characters).");
  return s;
}

function reqString(args, keys, label, maxLen = 300) {
  const s = optString(args, keys, label, maxLen);
  if (s === undefined) throw new ToolError("Invalid arguments: '" + label + "' is required and must be a non-empty string.");
  return s;
}

function toNumber(v, label) {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new ToolError("Invalid arguments: '" + label + "' must be a finite number.");
  return n;
}

function optNumber(args, keys, label, min, max) {
  const v = pick(args, keys);
  if (v === undefined) return undefined;
  const n = toNumber(v, label);
  if (min !== undefined && n < min) throw new ToolError("Invalid arguments: '" + label + "' must be >= " + min + ".");
  if (max !== undefined && n > max) throw new ToolError("Invalid arguments: '" + label + "' must be <= " + max + ".");
  return n;
}

function optInt(args, keys, label, min, max) {
  const n = optNumber(args, keys, label, min, max);
  if (n === undefined) return undefined;
  if (!Number.isInteger(n)) throw new ToolError("Invalid arguments: '" + label + "' must be an integer.");
  return n;
}

function optBool(args, keys, fallback) {
  const v = pick(args, keys);
  if (v === undefined) return fallback;
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (s === "true" || s === "1") return true;
    if (s === "false" || s === "0") return false;
  }
  throw new ToolError("Invalid arguments: '" + keys[0] + "' must be a boolean.");
}

function optEnum(args, keys, label, allowed) {
  const v = optString(args, keys, label, 40);
  if (v === undefined) return undefined;
  const s = v.toLowerCase();
  if (!allowed.includes(s)) throw new ToolError("Invalid arguments: '" + label + "' must be one of " + allowed.join(", ") + ".");
  return s;
}

function optCountry(args, keys, label) {
  const v = optString(args, keys, label, 10);
  if (v === undefined) return undefined;
  if (!/^[A-Za-z]{2}$/.test(v)) throw new ToolError("Invalid arguments: '" + label + "' must be a 2-letter ISO 3166-1 country code, e.g. DE.");
  return v.toUpperCase();
}

function reqCountry(args, keys, label) {
  const c = optCountry(args, keys, label);
  if (c === undefined) throw new ToolError("Invalid arguments: '" + label + "' is required (2-letter ISO 3166-1 country code, e.g. DE).");
  return c;
}

function optCurrency(args, keys, label) {
  const v = optString(args, keys, label, 10);
  if (v === undefined) return undefined;
  if (!/^[A-Za-z]{3}$/.test(v)) throw new ToolError("Invalid arguments: '" + label + "' must be a 3-letter ISO 4217 currency code, e.g. EUR.");
  return v.toUpperCase();
}

function isValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function optDate(args, keys, label) {
  const v = optString(args, keys, label, 10);
  if (v === undefined) return undefined;
  if (!isValidDate(v)) throw new ToolError("Invalid arguments: '" + label + "' must be a valid date in YYYY-MM-DD format.");
  return v;
}

function optRegion(args, keys) {
  const v = optString(args, keys, keys[0], 10);
  if (v === undefined) return undefined;
  if (!/^[A-Za-z0-9-]{1,10}$/.test(v)) throw new ToolError("Invalid arguments: '" + keys[0] + "' must be a subdivision code, e.g. US-CA.");
  return v.toUpperCase();
}

function parseLineItems(args) {
  const v = args.line_items ?? args.lineItems;
  if (v == null) return undefined;
  if (!Array.isArray(v)) throw new ToolError("Invalid arguments: 'line_items' must be an array.");
  if (v.length === 0) throw new ToolError("Invalid arguments: 'line_items' must contain at least one line.");
  if (v.length > 100) throw new ToolError("Invalid arguments: 'line_items' supports at most 100 lines.");
  return v.map((line, i) => {
    if (!line || typeof line !== "object" || Array.isArray(line)) throw new ToolError("Invalid arguments: line_items[" + i + "] must be an object.");
    const unit = line.unit_amount ?? line.unitAmount ?? line.amount;
    if (unit === undefined || unit === null) throw new ToolError("Invalid arguments: line_items[" + i + "].unit_amount is required.");
    const out = { unit_amount: toNumber(unit, "line_items[" + i + "].unit_amount") };
    if (out.unit_amount < 0) throw new ToolError("Invalid arguments: line_items[" + i + "].unit_amount must be >= 0.");
    if (line.quantity !== undefined && line.quantity !== null) {
      out.quantity = toNumber(line.quantity, "line_items[" + i + "].quantity");
      if (out.quantity < 0) throw new ToolError("Invalid arguments: line_items[" + i + "].quantity must be >= 0.");
    }
    if (line.description !== undefined && line.description !== null) {
      if (typeof line.description !== "string") throw new ToolError("Invalid arguments: line_items[" + i + "].description must be a string.");
      out.description = line.description.slice(0, 300);
    }
    const cat = line.product_category ?? line.productCategory;
    if (cat !== undefined && cat !== null) {
      const c = String(cat).toLowerCase();
      if (!CATEGORIES.includes(c)) throw new ToolError("Invalid arguments: line_items[" + i + "].product_category must be one of " + CATEGORIES.join(", ") + ".");
      out.product_category = c;
    }
    return out;
  });
}

export function parseTaxInput(rawArgs) {
  const args = asObject(rawArgs);
  const body = {
    seller_country: reqCountry(args, ["seller_country", "sellerCountry", "seller"], "seller_country"),
    buyer_country: reqCountry(args, ["buyer_country", "buyerCountry", "buyer"], "buyer_country"),
  };
  const state = optString(args, ["buyer_state", "buyerState", "state", "province"], "buyer_state", 40);
  if (state) body.buyer_state = state;
  const buyerType = optEnum(args, ["buyer_type", "buyerType"], "buyer_type", ["b2c", "b2b"]);
  if (buyerType) body.buyer_type = buyerType;
  const vat = optString(args, ["buyer_vat_id", "buyerVatId", "vat_id", "vat_number"], "buyer_vat_id", 40);
  if (vat) {
    if (!/^[A-Za-z0-9\s.\-/]+$/.test(vat)) throw new ToolError("Invalid arguments: 'buyer_vat_id' contains invalid characters.");
    body.buyer_vat_id = vat;
  }
  const vies = optBool(args, ["verify_vies", "verifyVies"], undefined);
  if (vies !== undefined) body.verify_vies = vies;
  const currency = optCurrency(args, ["currency"], "currency");
  if (currency) body.currency = currency;
  const amount = optNumber(args, ["amount"], "amount", 0, 1e15);
  const lines = parseLineItems(args);
  if (amount === undefined && lines === undefined) throw new ToolError("Invalid arguments: provide 'amount' or 'line_items'.");
  if (amount !== undefined && lines !== undefined) throw new ToolError("Invalid arguments: provide either 'amount' or 'line_items', not both.");
  if (amount !== undefined) body.amount = amount;
  if (lines !== undefined) body.line_items = lines;
  const incl = optBool(args, ["tax_inclusive", "taxInclusive"], undefined);
  if (incl !== undefined) body.tax_inclusive = incl;
  const cat = optEnum(args, ["product_category", "productCategory", "category"], "product_category", CATEGORIES);
  if (cat) body.product_category = cat;
  const supply = optEnum(args, ["supply_type", "supplyType"], "supply_type", ["goods", "services"]);
  if (supply) body.supply_type = supply;
  const basis = optEnum(args, ["rate_basis", "rateBasis"], "rate_basis", ["combined", "state"]);
  if (basis) body.rate_basis = basis;
  const resale = optBool(args, ["buyer_resale_certificate", "buyerResaleCertificate"], undefined);
  if (resale !== undefined) body.buyer_resale_certificate = resale;
  const oss = optBool(args, ["above_oss_threshold", "aboveOssThreshold"], undefined);
  if (oss !== undefined) body.above_oss_threshold = oss;
  const asOf = optDate(args, ["as_of", "asOf"], "as_of");
  if (asOf) body.as_of = asOf;
  return body;
}

function qs(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? "?" + s : "";
}

// ---------------------------------------------------------------------------
// Upstream calls
// ---------------------------------------------------------------------------

const UPSTREAMS = {
  TAX_FX_API: { host: "global-tax-fx-api", label: "Global tax & FX API" },
  HOLIDAYS_SLA_API: { host: "global-holidays-sla-api", label: "Global holidays & SLA API" },
};

async function callUpstream(env, binding, path, jsonBody) {
  const meta = UPSTREAMS[binding];
  const svc = env && env[binding];
  if (!svc || typeof svc.fetch !== "function") {
    throw new ToolError(meta.label + " is not bound. Expected service binding " + binding + ".");
  }
  let response;
  try {
    const init = {
      method: jsonBody ? "POST" : "GET",
      headers: { Accept: "application/json", "User-Agent": "global-tax-fx-mcp/1.0" },
    };
    if (jsonBody) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(jsonBody);
    }
    response = await svc.fetch(new Request("https://" + meta.host + path, init));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ToolError(meta.label + " request failed: " + msg);
  }
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok || (body && body.success === false)) {
    const detail =
      (body && body.error && (body.error.message || body.error.code)) ||
      (body && typeof body.error === "string" && body.error) ||
      (body && body.message) ||
      "HTTP " + response.status;
    throw new ToolError(meta.label + " request failed: " + detail);
  }
  if (!body || typeof body !== "object") throw new ToolError(meta.label + " returned an empty or invalid response.");
  return body;
}

function omit(obj, keys) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) if (!keys.includes(k)) out[k] = v;
  return out;
}

async function fetchTax(env, body) {
  const data = await callUpstream(env, "TAX_FX_API", "/v1/tax/calculate", body);
  return omit(data, ["success", "processing_ms"]);
}

async function fetchVat(env, p) {
  const data = await callUpstream(env, "TAX_FX_API", "/v1/tax/validate-vat" + qs({ vat_id: p.vatId, country: p.country, vies: p.vies }));
  return omit(data, ["success", "processing_ms"]);
}

async function fetchFx(env, from, to, amount) {
  const data = await callUpstream(env, "TAX_FX_API", "/v1/fx/convert" + qs({ from, to, amount }));
  return omit(data, ["success", "processing_ms"]);
}

async function fetchBusinessDays(env, p) {
  const data = await callUpstream(
    env,
    "HOLIDAYS_SLA_API",
    "/v1/business-days/add" +
      qs({ country: p.country, start_date: p.startDate, days: p.days, region: p.region, weekend: p.weekend, exclude_holidays: p.excludeHolidays, roll: p.roll })
  );
  return omit(data, ["success", "processing_ms"]);
}

async function fetchSla(env, body) {
  const data = await callUpstream(env, "HOLIDAYS_SLA_API", "/v1/sla/due-date", body);
  return omit(data, ["success", "processing_ms"]);
}

// ---------------------------------------------------------------------------
// Calendar helpers (calendar-day payment terms)
// ---------------------------------------------------------------------------

export function addCalendarDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Tool dispatch
// ---------------------------------------------------------------------------

function parseBusinessDaysArgs(args) {
  const p = {
    country: reqCountry(args, ["country", "country_code"], "country"),
    startDate: optDate(args, ["start_date", "startDate", "date"], "start_date"),
    days: optInt(args, ["days", "business_days"], "days", -2000, 2000),
    region: optRegion(args, ["region"]),
    weekend: optString(args, ["weekend"], "weekend", 60),
    excludeHolidays: optBool(args, ["exclude_holidays", "excludeHolidays"], undefined),
    roll: optEnum(args, ["roll"], "roll", ["forward", "backward"]),
  };
  if (!p.startDate) throw new ToolError("Invalid arguments: 'start_date' is required in business-day mode (YYYY-MM-DD).");
  if (p.days === undefined) throw new ToolError("Invalid arguments: 'days' is required in business-day mode (integer; negative subtracts).");
  if (p.weekend && !/^[A-Za-z,\s]+$/.test(p.weekend)) throw new ToolError("Invalid arguments: 'weekend' must be comma-separated weekday names, e.g. fri,sat.");
  return p;
}

function parseSlaArgs(args) {
  const body = { country: reqCountry(args, ["country", "country_code"], "country") };
  const ts = reqString(args, ["start_timestamp", "startTimestamp", "start"], "start_timestamp", 40);
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.test(ts)) {
    throw new ToolError("Invalid arguments: 'start_timestamp' must be an ISO-8601 timestamp, e.g. 2026-09-23T16:00:00.");
  }
  body.start_timestamp = ts;
  const hours = optNumber(args, ["sla_hours", "slaHours", "hours"], "sla_hours", 0, 100000);
  if (hours === undefined) throw new ToolError("Invalid arguments: 'sla_hours' is required in SLA mode.");
  body.sla_hours = hours;
  const tz = optString(args, ["timezone", "tz"], "timezone", 64);
  if (tz) {
    if (!/^[A-Za-z0-9_+\-/]+$/.test(tz)) throw new ToolError("Invalid arguments: 'timezone' must be an IANA timezone, e.g. Asia/Seoul.");
    body.timezone = tz;
  }
  for (const k of ["work_start", "work_end"]) {
    const v = optString(args, [k], k, 5);
    if (v) {
      if (!/^([01]\d|2[0-4]):[0-5]\d$/.test(v)) throw new ToolError("Invalid arguments: '" + k + "' must be HH:MM, e.g. 09:00.");
      body[k] = v;
    }
  }
  const ex = optBool(args, ["exclude_holidays", "excludeHolidays"], undefined);
  if (ex !== undefined) body.exclude_holidays = ex;
  const region = optRegion(args, ["region"]);
  if (region) body.region = region;
  const mode = optEnum(args, ["sla_mode"], "sla_mode", ["business_hours", "elapsed"]);
  if (mode) body.mode = mode;
  return body;
}

function errMsg(reason) {
  return reason instanceof Error ? reason.message : String(reason);
}

async function crossBorderQuote(env, rawArgs) {
  const started = Date.now();
  const args = asObject(rawArgs);
  const taxBody = parseTaxInput(args);
  const target = optCurrency(args, ["target_currency", "targetCurrency", "settlement_currency"], "target_currency");
  const invoiceDate = optDate(args, ["invoice_date", "invoiceDate", "issue_date", "start_date"], "invoice_date") || todayUtc();
  const terms = optInt(args, ["payment_terms_days", "paymentTermsDays", "net_days", "net_terms"], "payment_terms_days", 0, 365) ?? 30;
  const basis = optEnum(args, ["payment_terms_basis", "paymentTermsBasis"], "payment_terms_basis", ["business_days", "calendar_days"]) ?? "business_days";
  const dueCountry = optCountry(args, ["due_date_country", "dueDateCountry"], "due_date_country") || taxBody.buyer_country;
  const dueRegion = optRegion(args, ["due_date_region", "dueDateRegion"]);
  const invoiceCurrency = taxBody.currency || "USD";

  const bdParams =
    basis === "calendar_days"
      ? { country: dueCountry, startDate: addCalendarDays(invoiceDate, terms), days: 0, region: dueRegion, roll: "forward" }
      : { country: dueCountry, startDate: invoiceDate, days: terms, region: dueRegion };

  const [taxRes, dueRes] = await Promise.allSettled([fetchTax(env, taxBody), fetchBusinessDays(env, bdParams)]);

  const sections = {};
  const unavailable = [];
  let tax = null;
  if (taxRes.status === "fulfilled") {
    tax = taxRes.value;
    sections.tax = { ok: true, ...tax };
  } else {
    unavailable.push("tax");
    sections.tax = { ok: false, error: errMsg(taxRes.reason) };
  }

  let due = null;
  if (dueRes.status === "fulfilled") {
    due = dueRes.value;
    sections.payment_due_date = {
      ok: true,
      payment_terms: "net " + terms + " " + basis.replace("_", " "),
      invoice_date: invoiceDate,
      due_date: due.target_date ?? null,
      due_weekday: due.target_weekday ?? null,
      ...due,
    };
  } else {
    unavailable.push("payment_due_date");
    sections.payment_due_date = { ok: false, error: errMsg(dueRes.reason) };
  }

  let fx = null;
  const needsFx = target !== undefined && target !== invoiceCurrency;
  if (!needsFx) {
    sections.fx = {
      ok: true,
      skipped: true,
      reason: target === undefined ? "No target_currency requested." : "target_currency equals the invoice currency (" + invoiceCurrency + ").",
    };
  } else if (!tax) {
    unavailable.push("fx");
    sections.fx = { ok: false, skipped: true, reason: "FX conversion skipped because the tax calculation failed." };
  } else {
    try {
      fx = await fetchFx(env, invoiceCurrency, target, tax.total);
      sections.fx = { ok: true, ...fx };
    } catch (err) {
      unavailable.push("fx");
      sections.fx = { ok: false, error: errMsg(err) };
    }
  }

  const requested = 2 + (needsFx ? 1 : 0);
  const okCount = requested - unavailable.length;
  if (okCount === 0) throw new ToolError("Invoice quote failed: every requested section failed. " + JSON.stringify(sections));

  const summary = {
    seller_country: taxBody.seller_country,
    buyer_country: taxBody.buyer_country,
    buyer_type: tax ? tax.buyer_type ?? taxBody.buyer_type ?? "b2c" : taxBody.buyer_type ?? "b2c",
    invoice_currency: invoiceCurrency,
    subtotal: tax ? tax.subtotal ?? null : null,
    tax_amount: tax ? tax.tax_amount ?? null : null,
    total: tax ? tax.total ?? null : null,
    applied_rate: tax ? tax.applied_rate ?? null : null,
    tax_treatment: tax ? tax.treatment ?? null : null,
    reverse_charge: tax ? tax.treatment === "reverse_charge" : null,
    invoice_note: tax ? tax.invoice_note ?? null : null,
    settlement_currency: needsFx ? target : invoiceCurrency,
    settlement_total: needsFx ? (fx ? fx.converted_amount ?? null : null) : tax ? tax.total ?? null : null,
    settlement_total_formatted: needsFx ? (fx ? fx.converted_amount_formatted ?? null : null) : tax && tax.total != null ? String(tax.total) : null,
    fx_rate: fx ? fx.rate ?? null : null,
    fx_rate_date: fx ? fx.rate_date ?? null : null,
    invoice_date: invoiceDate,
    payment_terms: "net " + terms + " " + basis.replace("_", " "),
    payment_due_date: due ? due.target_date ?? null : null,
    payment_due_weekday: due ? due.target_weekday ?? null : null,
  };

  return {
    tool: "cross_border_invoice_quote",
    status: unavailable.length ? "partial" : "complete",
    sections_ok: okCount,
    sections_requested: requested,
    unavailable_sections: unavailable,
    summary,
    sections,
    processing_ms: Date.now() - started,
    disclaimer: DISCLAIMER,
    upgrade: upgradeFor(["tax_fx", "holidays_sla"]),
  };
}

export async function handleToolCall(env, name, rawArgs) {
  const args = asObject(rawArgs);
  if (!MCP_TOOLS.some((t) => t.name === name)) throw new ToolError("Unknown tool: " + (name || "(missing name)"));

  if (name === "calculate_global_tax") {
    const body = parseTaxInput(args);
    const data = await fetchTax(env, body);
    return { tool: name, ...data, upgrade: upgradeFor("tax_fx") };
  }

  if (name === "validate_vat_number") {
    const vatId = reqString(args, ["vat_id", "vatId", "vat_number", "vatNumber", "vat", "tax_id"], "vat_id", 40);
    if (!/^[A-Za-z0-9\s.\-/]+$/.test(vatId)) throw new ToolError("Invalid arguments: 'vat_id' contains invalid characters.");
    const country = optCountry(args, ["country", "country_code"], "country");
    const vies = optBool(args, ["vies", "verify_vies"], undefined);
    const data = await fetchVat(env, { vatId, country, vies });
    return { tool: name, ...data, upgrade: upgradeFor("tax_fx") };
  }

  if (name === "convert_ecb_currency") {
    const from = optCurrency(args, ["from", "from_currency", "source_currency"], "from");
    const to = optCurrency(args, ["to", "to_currency", "target_currency"], "to");
    if (!from) throw new ToolError("Invalid arguments: 'from' is required (3-letter ISO 4217 currency code).");
    if (!to) throw new ToolError("Invalid arguments: 'to' is required (3-letter ISO 4217 currency code).");
    const amount = optNumber(args, ["amount"], "amount", 0, 1e15);
    if (amount === undefined) throw new ToolError("Invalid arguments: 'amount' is required and must be a non-negative number.");
    const data = await fetchFx(env, from, to, amount);
    return { tool: name, ...data, upgrade: upgradeFor("tax_fx") };
  }

  if (name === "calculate_business_days_and_sla") {
    const explicit = optEnum(args, ["mode"], "mode", ["business_days", "sla"]);
    const slaHint = pick(args, ["sla_hours", "slaHours", "start_timestamp", "startTimestamp"]) !== undefined;
    const mode = explicit || (slaHint ? "sla" : "business_days");
    if (mode === "sla") {
      const body = parseSlaArgs(args);
      const data = await fetchSla(env, body);
      return { tool: name, ...data, mode: "sla", sla_mode: data.mode ?? null, upgrade: upgradeFor("holidays_sla") };
    }
    const p = parseBusinessDaysArgs(args);
    const data = await fetchBusinessDays(env, p);
    return { tool: name, ...data, mode: "business_days", upgrade: upgradeFor("holidays_sla") };
  }

  if (name === "cross_border_invoice_quote") return crossBorderQuote(env, args);

  throw new ToolError("Unknown tool: " + name);
}

// ---------------------------------------------------------------------------
// HTTP / JSON-RPC
// ---------------------------------------------------------------------------

function landingBody() {
  return {
    name: "Global Tax, VAT/GST, Live ECB FX & Business-Day SLA MCP",
    registry_name: REGISTRY_NAME,
    version: SERVICE_VERSION,
    transport: "streamable-http",
    protocol: "JSON-RPC 2.0",
    description:
      "Remote MCP server for Cursor, Claude Desktop, Windsurf, and Cline. Calculate VAT/GST/US sales tax with B2B reverse charge, validate VAT and business tax IDs with live EU VIES, convert 30+ currencies with live ECB rates, compute holiday-aware business days and SLA due dates across 57 countries, and produce a one-shot cross-border invoice quote.",
    endpoints: {
      mcp: PUBLIC_BASE + "/mcp",
      health: PUBLIC_BASE + "/health",
      server_card: PUBLIC_BASE + "/.well-known/mcp/server-card.json",
      registry_auth: PUBLIC_BASE + "/.well-known/mcp-registry-auth",
    },
    methods: ["initialize", "notifications/initialized", "ping", "tools/list", "tools/call"],
    tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
    production_apis: {
      provider_profile: RAPIDAPI_PROVIDER_URL,
      apis: Object.values(RAPIDAPI).map((p) => ({ listing: p.listing, name: p.product })),
    },
    repository: GITHUB_URL,
    client_config: {
      cursor: { mcpServers: { "global-tax-fx": { url: PUBLIC_BASE + "/mcp" } } },
      note: "Point any Streamable HTTP MCP client at " + PUBLIC_BASE + "/mcp",
    },
  };
}

function serverCard() {
  return {
    name: REGISTRY_NAME,
    title: "Global Tax, FX & SLA",
    description:
      "Tax, FX and SLA tools for AI agents: VAT/GST/US sales tax calculation, VAT ID validation with VIES, live ECB currency conversion, business days and SLA due dates, cross-border invoice quotes.",
    version: SERVICE_VERSION,
    websiteUrl: RAPIDAPI_PROVIDER_URL,
    repository: { url: GITHUB_URL, source: "github" },
    remotes: [{ type: "streamable-http", url: PUBLIC_BASE + "/mcp" }],
    tools: MCP_TOOLS.map((t) => t.name),
  };
}

async function upstreamHealth(env, binding) {
  const svc = env && env[binding];
  if (!svc || typeof svc.fetch !== "function") return "unbound";
  try {
    const res = await svc.fetch(new Request("https://" + UPSTREAMS[binding].host + "/health", { method: "GET" }));
    return res.ok ? "ok" : "error";
  } catch {
    return "error";
  }
}

async function handleOneRpc(body, env) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, payload: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } } };
  }
  const id = body.id ?? null;
  const method = typeof body.method === "string" ? body.method : "";

  if (method.startsWith("notifications/")) return { status: 202, payload: null };

  if (body.jsonrpc && body.jsonrpc !== "2.0") {
    return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request: jsonrpc must be 2.0" } } };
  }

  if (method === "initialize") {
    const clientProto = body.params && typeof body.params.protocolVersion === "string" ? body.params.protocolVersion : "2025-03-26";
    return {
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: clientProto,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVICE_NAME, version: SERVICE_VERSION, title: "Global Tax, FX & SLA" },
          instructions:
            "Use calculate_global_tax, validate_vat_number, convert_ecb_currency, or calculate_business_days_and_sla for one check, or cross_border_invoice_quote for tax + settlement FX + net-N payment due date in one call. Production REST usage: " +
            RAPIDAPI_PROVIDER_URL,
        },
      },
    };
  }

  if (method === "ping") return { status: 200, payload: { jsonrpc: "2.0", id, result: {} } };

  if (method === "tools/list") return { status: 200, payload: { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } } };

  if (method === "tools/call") {
    const params = body.params && typeof body.params === "object" ? body.params : {};
    const toolName = typeof params.name === "string" ? params.name : "";
    try {
      const output = await handleToolCall(env, toolName, params.arguments);
      return {
        status: 200,
        payload: {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(output, null, 2) }], structuredContent: output, isError: false },
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { status: 200, payload: { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: msg }], isError: true } } };
    }
  }

  return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } } };
}

async function handleMcpRequest(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return rpcError(null, -32700, "Parse error: invalid JSON", 400);
  }

  if (Array.isArray(body)) {
    if (body.length === 0) return rpcError(null, -32600, "Invalid Request", 400);
    const responses = [];
    let sawNotificationOnly = true;
    for (const item of body) {
      const one = await handleOneRpc(item, env);
      if (one.payload != null) {
        sawNotificationOnly = false;
        responses.push(one.payload);
      }
    }
    if (sawNotificationOnly) return new Response(null, { status: 202, headers: CORS_HEADERS });
    return jsonResponse(responses);
  }

  const one = await handleOneRpc(body, env);
  if (one.payload == null) return new Response(null, { status: 202, headers: CORS_HEADERS });
  return jsonResponse(one.payload, one.status);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (pathname === "/.well-known/mcp-registry-auth") {
      return new Response(MCP_REGISTRY_AUTH_RECORD, {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...CORS_HEADERS },
      });
    }

    if (pathname === "/.well-known/mcp/server-card.json" || pathname === "/.well-known/mcp.json") return jsonResponse(serverCard());

    if (pathname === "/health") {
      const [tax, hol] = await Promise.all([upstreamHealth(env, "TAX_FX_API"), upstreamHealth(env, "HOLIDAYS_SLA_API")]);
      const allOk = [tax, hol].every((s) => s === "ok");
      return jsonResponse({
        status: allOk ? "ok" : "degraded",
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        transport: "streamable-http",
        registry_name: REGISTRY_NAME,
        tools: MCP_TOOLS.map((t) => t.name),
        upstreams: { global_tax_fx_api: tax, global_holidays_sla_api: hol },
      });
    }

    if (pathname === "/mcp") {
      if (request.method === "POST") return handleMcpRequest(request, env);
      return jsonResponse(
        {
          service: SERVICE_NAME,
          transport: "streamable-http",
          message: "Send JSON-RPC 2.0 POST requests to /mcp (methods: initialize, tools/list, tools/call, ping).",
        },
        405,
        { Allow: "POST, OPTIONS" }
      );
    }

    if (pathname === "/") return jsonResponse(landingBody());

    return jsonResponse({ error: "Not found", path: pathname }, 404);
  },
};
