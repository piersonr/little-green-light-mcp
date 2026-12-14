// Add one gift to one existing constituent, through the same
// preview -> one-use token -> stale check -> single write -> verify pattern as
// name-updates.js and address-updates.js.
//
// Endpoint and fields from LGL's API docs
// (api.littlegreenlight.com/api-docs/static.html, "Gifts", read 2026-12-13):
//   POST /constituents/{constituent_id}/gifts
//   gift_type_id and gift_type_name are marked required; the rest are optional.
// Not yet exercised against the live account: the first real use should be
// checked in the staff app as well as by this module's verifying re-read.
//
// Deliberately not supported: editing or deleting gifts, soft credits,
// tributes, gift custom fields (Referral source / Referring board member),
// ack_template_name (a PATCH with it returned 200 and changed nothing, see
// AGENTS.md), and native Stewards (not in LGL's published API).
import { createHash, randomBytes } from "node:crypto";
import { request, throttle, waitForCapacity, authenticatedHeaders, LglError } from "./lgl.js";
import { constituentLocks } from "./locks.js";

const API = "https://api.littlegreenlight.com/api/v1";

// The only fields this module may send.
const GIFT_FIELDS = new Set([
  "gift_type_id", "gift_type_name", "gift_category_id", "campaign_id", "fund_id", "appeal_id",
  "received_amount", "received_date", "deposit_date", "deposited_amount", "payment_type_id",
  "check_number", "deductible_amount", "note",
]);
// Fields compared numerically on the verifying re-read.
const MONEY_FIELDS = new Set(["received_amount", "deposited_amount", "deductible_amount"]);
// Sent only so LGL can match the type; the id is what is verified.
const LABEL_FIELDS = new Set(["gift_type_name"]);

// Lookups the caller may name instead of giving an id.
const REFS = Object.freeze({
  gift_type: { path: "/gift_types", field: "gift_type_id", noun: "gift type" },
  gift_category: { path: "/gift_categories", field: "gift_category_id", noun: "gift category" },
  fund: { path: "/funds", field: "fund_id", noun: "fund" },
  appeal: { path: "/appeals", field: "appeal_id", noun: "appeal" },
  campaign: { path: "/campaigns", field: "campaign_id", noun: "campaign" },
  payment_type: { path: "/payment_types", field: "payment_type_id", noun: "payment type" },
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// GET /constituents/{id}/gifts returns compact rows (id, gift type, `amount`,
// `date`), not full gifts: confirmed live 2026-12-13. Full gifts, with fund,
// payment type, check number and note, come only from /gifts/search.
const amountOf = g => Number(g?.received_amount ?? g?.amount);
const dateOf = g => g?.received_date ?? g?.date ?? null;

function fail(message) { throw new LglError(message); }

function exactId(value, label) {
  const text = String(value);
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) {
    fail(`A positive, exact LGL ${label} ID is required.`);
  }
  return Number(text);
}

function text(field, value, { max = 250, multiline = false } = {}) {
  if (typeof value !== "string") fail(`${field} must be text.`);
  const trimmed = value.trim();
  const control = multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (trimmed.length > max || control.test(trimmed)) {
    fail(`${field} must be at most ${max} characters, without control characters.`);
  }
  return trimmed;
}

function money(field, value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 10_000_000) {
    fail(`${field} must be a positive amount in dollars.`);
  }
  if (Math.round(value * 100) !== Math.round(value * 100 * 1e6) / 1e6) {
    fail(`${field} must have at most two decimal places.`);
  }
  return Math.round(value * 100) / 100;
}

/** A real calendar date, not in the future (local time on this machine). */
function date(field, value, today) {
  if (typeof value !== "string" || !DATE_RE.test(value)) fail(`${field} must be YYYY-MM-DD.`);
  const [y, m, d] = value.split("-").map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) {
    fail(`${field} is not a real date: ${value}.`);
  }
  if (y < 1990) fail(`${field} is implausibly early: ${value}.`);
  if (value > today) fail(`${field} (${value}) is in the future.`);
  return value;
}

function localToday(now = new Date()) {
  const p = n => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  }
  return value;
}
const encode = value => JSON.stringify(stable(value));
const fingerprint = value => createHash("sha256").update(encode(value)).digest("hex");
const norm = value => (value === "" || value === undefined ? null : value);

function identityOf(record) {
  return {
    id: record.id,
    is_org: record.is_org,
    name: record.is_org ? record.org_name :
      [record.first_name, record.middle_name, record.last_name].filter(Boolean).join(" "),
  };
}

/** Compact view of one gift, for previews and results. */
export function shapeSavedGift(g) {
  return {
    id: g.id,
    received_date: dateOf(g),
    received_amount: Number.isFinite(amountOf(g)) ? amountOf(g) : null,
    fund: g.fund_name ?? g.fund_id ?? null,
    appeal: g.appeal_name ?? g.appeal_id ?? null,
    campaign: g.campaign_name ?? g.campaign_id ?? null,
    gift_type: g.gift_type_name ?? null,
    payment_type: g.payment_type_name ?? g.payment_type_id ?? null,
    check_number: g.check_number ?? null,
    deposit_date: g.deposit_date ?? null,
  };
}

// --- read helpers ----------------------------------------------------------

async function readRecord(read, id) {
  const record = await read(`/constituents/${id}`);
  if (!record || record.id !== id || typeof record.is_org !== "boolean") {
    fail("LGL returned a different or incomplete constituent. No gift was prepared.");
  }
  return record;
}

/** Every gift on the constituent, paged to completion; refuses a partial list. */
async function readGifts(read, id) {
  const items = [];
  for (let page = 0; page < 40; page++) {
    const payload = await read(`/constituents/${id}/gifts`, { limit: 250, offset: items.length });
    const batch = payload?.items;
    const total = Number(payload?.total_items);
    if (!Array.isArray(batch) || payload?.total_items == null || !Number.isFinite(total)) {
      fail("LGL returned an unexpected gift list, so existing gifts cannot be checked for duplicates. No gift was prepared.");
    }
    for (const g of batch) {
      if (!g || !Number.isSafeInteger(g.id)) fail("LGL returned a gift without an id. No gift was prepared.");
    }
    items.push(...batch);
    if (items.length >= total || batch.length === 0) {
      if (items.length !== total) fail("LGL's gift count did not match the gifts returned. No gift was prepared.");
      return items.sort((a, b) => a.id - b.id);
    }
  }
  fail("This constituent has too many gifts to check for duplicates. No gift was prepared.");
}

/**
 * The full saved gift, found by id in /gifts/search for its received date.
 * Returns null when it is not there.
 */
async function readFullGift(read, giftId, receivedDate) {
  let offset = 0;
  for (let page = 0; page < 20; page++) {
    const payload = await read("/gifts/search", {
      "q[]": [`date_from=${receivedDate}`, `date_to=${receivedDate}`], limit: 100, offset });
    const batch = payload?.items;
    if (!Array.isArray(batch)) fail("LGL returned an unexpected gift search result.");
    const hit = batch.find(g => g?.id === giftId);
    if (hit) return hit;
    offset += batch.length;
    if (batch.length === 0 || offset >= Number(payload?.total_items ?? 0)) return null;
  }
  return null;
}

// LGL fills in `categories` (the derived Giving Status) in the background,
// seconds after a constituent is created and again after a gift posts, so it
// is left out of the stale check. Confirmed live 2026-12-13: a gift preview
// made right after a create was refused for this alone.
function staleView(record) {
  const { categories, ...rest } = record;
  return rest;
}

async function readState(read, id) {
  const record = await readRecord(read, id);
  const gifts = await readGifts(read, id);
  return { record: staleView(record), gifts };
}

// --- fixed write transport -------------------------------------------------

export const WRITE_WINDOW_MS = 10000;

/**
 * POST one gift to an existing constituent. Returns LGL's response body when
 * it is JSON, else null. Exported for offline tests only.
 */
export async function postGift(constituentIdValue, body, { notAfter } = {}) {
  const id = exactId(constituentIdValue, "constituent");
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("Invalid gift payload.");
  for (const key of Object.keys(body)) if (!GIFT_FIELDS.has(key)) fail(`Field '${key}' is outside the permitted gift fields.`);
  for (const key of ["gift_type_id", "gift_type_name", "received_amount", "received_date", "fund_id"]) {
    if (body[key] === undefined) fail(`Every gift write must send ${key}.`);
  }
  if (!Number.isFinite(notAfter)) fail("Every gift write needs a deadline from its stale check.");
  await throttle();
  if (Date.now() > notAfter) {
    fail("The gift was not sent: the rate-limit wait outlasted the stale check. Prepare a fresh preview.");
  }
  const headers = { ...authenticatedHeaders(), "Content-Type": "application/json" };
  let response;
  try {
    response = await fetch(`${API}/constituents/${id}/gifts`, { method: "POST", headers,
      body: JSON.stringify(body), signal: AbortSignal.timeout(30000), redirect: "error" });
  } catch {
    fail("The gift create outcome is unknown after a transport failure. Re-read the constituent's gifts before preparing another; this request was not retried.");
  }
  if (!response.ok) {
    const unknown = response.status >= 500;
    throw new LglError(
      `LGL returned HTTP ${response.status} for the gift create. ` +
      (unknown ? "The outcome is unknown; re-read the constituent's gifts before retrying. " : "") +
      "No retry was sent.",
      { status: response.status },
    );
  }
  try { return await response.json(); } catch { return null; }
}

// --- service ----------------------------------------------------------------

export function createGiftCreateService({
  read = request, post = postGift, locks = constituentLocks, capacity = waitForCapacity,
  today = () => localToday(),
} = {}) {
  const plans = new Map();
  const busy = locks;

  /** Resolve an id or an exact (case-insensitive) name against one lookup. */
  async function resolve(kind, value) {
    const { path, noun } = REFS[kind];
    const payload = await read(path, { limit: 250, offset: 0 });
    const items = payload?.items;
    if (!Array.isArray(items)) fail(`LGL returned an unexpected ${noun} list.`);
    const label = item => String(item?.name ?? item?.display_name ?? "");
    let matches;
    if (typeof value === "number" || /^[1-9]\d*$/.test(String(value))) {
      matches = items.filter(item => item?.id === Number(value));
    } else {
      const wanted = text(kind, value, { max: 250 }).toLowerCase();
      matches = items.filter(item => label(item).trim().toLowerCase() === wanted);
    }
    if (matches.length !== 1) {
      const known = items.map(item => `${label(item)} (${item?.id})`).join(", ");
      fail(matches.length
        ? `More than one ${noun} matches '${value}'. Use its id: ${known}.`
        : `No ${noun} matches '${value}'. Available: ${known || "none"}.`);
    }
    return { id: matches[0].id, name: label(matches[0]) };
  }

  async function preview(args = {}) {
    const id = exactId(args.constituent_id, "constituent");
    const now = today();
    const amount = money("amount", args.amount);
    const giftDate = date("gift_date", args.gift_date, now);
    const depositDate = args.deposit_date === undefined ? undefined : date("deposit_date", args.deposit_date, now);
    if (depositDate && depositDate < giftDate) fail("deposit_date cannot be before gift_date.");
    const deposited = args.deposited_amount === undefined ? undefined : money("deposited_amount", args.deposited_amount);
    const deductible = args.deductible_amount === undefined ? undefined : money("deductible_amount", args.deductible_amount);
    if (deductible !== undefined && deductible > amount) fail("deductible_amount cannot exceed amount.");
    if (args.fund === undefined) fail("fund is required. Use Shades for shade-campaign gifts or General Fund otherwise.");
    const checkNumber = args.check_number === undefined ? undefined : text("check_number", String(args.check_number), { max: 50 });
    const note = args.note === undefined ? undefined : text("note", args.note, { max: 2000, multiline: true });
    if (args.allow_duplicate !== undefined && typeof args.allow_duplicate !== "boolean") fail("allow_duplicate must be true or false.");

    const resolved = {};
    const wanted = { gift_type: args.gift_type ?? "Gift", gift_category: args.gift_category ?? "Donation",
      fund: args.fund, appeal: args.appeal, campaign: args.campaign, payment_type: args.payment_type };
    for (const [kind, value] of Object.entries(wanted)) {
      if (value === undefined || value === null || value === "") continue;
      resolved[kind] = await resolve(kind, value);
    }

    const { record, gifts } = await readState(read, id);

    // Same amount on the same date is treated as a likely double entry unless
    // the caller says it is intentional. The constituent's gift list carries
    // no check numbers, so a check number match is only seen when a row
    // happens to include one.
    const duplicates = gifts.filter(g =>
      (Math.abs(amountOf(g) - amount) < 0.005 && dateOf(g) === giftDate) ||
      (checkNumber && g.check_number != null && String(g.check_number).trim() === checkNumber &&
        Math.abs(amountOf(g) - amount) < 0.005));
    if (duplicates.length && args.allow_duplicate !== true) {
      return {
        status: "possible_duplicate",
        constituent: identityOf(record),
        matching_gifts: duplicates.map(shapeSavedGift),
        message: "This constituent already has a gift with the same amount and date (or check number). No preview was prepared. If this is a separate gift, preview again with allow_duplicate: true after the user confirms.",
      };
    }

    const payload = {
      gift_type_id: resolved.gift_type.id,
      gift_type_name: resolved.gift_type.name,
      ...(resolved.gift_category ? { gift_category_id: resolved.gift_category.id } : {}),
      fund_id: resolved.fund.id,
      ...(resolved.appeal ? { appeal_id: resolved.appeal.id } : {}),
      ...(resolved.campaign ? { campaign_id: resolved.campaign.id } : {}),
      received_amount: amount,
      received_date: giftDate,
      ...(depositDate ? { deposit_date: depositDate } : {}),
      ...(deposited !== undefined ? { deposited_amount: deposited } : {}),
      ...(deductible !== undefined ? { deductible_amount: deductible } : {}),
      ...(resolved.payment_type ? { payment_type_id: resolved.payment_type.id } : {}),
      ...(checkNumber ? { check_number: checkNumber } : {}),
      ...(note ? { note } : {}),
    };

    const notes = [];
    if (checkNumber && !resolved.payment_type) notes.push("A check number was given without a payment type.");
    if (duplicates.length) notes.push(`allow_duplicate: true — ${duplicates.length} existing gift(s) match on amount and date or check number.`);
    notes.push("Not set by this tool: gift custom fields (Referral source, Referring board member), soft credits, and the constituent's Stewards. Set those in the LGL staff app if needed.");

    if (plans.size >= 100) fail("Too many unused previews in this server session. Restart the MCP server to clear them.");
    const token = randomBytes(24).toString("hex");
    plans.set(token, { id, payload, fingerprint: fingerprint({ record, gifts }), beforeIds: gifts.map(g => g.id) });
    return {
      status: "preview",
      constituent: identityOf(record),
      gift: {
        amount, gift_date: giftDate,
        ...(depositDate ? { deposit_date: depositDate } : {}),
        ...Object.fromEntries(Object.entries(resolved).map(([kind, r]) => [kind, `${r.name} (${r.id})`])),
        ...(checkNumber ? { check_number: checkNumber } : {}),
        ...(note ? { note } : {}),
      },
      request: { method: `POST /constituents/${id}/gifts`, body: payload },
      existing_gift_count: gifts.length,
      notes,
      confirmation_token: token,
      instruction: "Show this gift to the user and obtain approval before applying. A preview token is not approval. The token is valid only in this MCP server session.",
    };
  }

  function compareGift(saved, payload) {
    const problems = [];
    for (const [key, sent] of Object.entries(payload)) {
      if (LABEL_FIELDS.has(key)) continue;
      if (!Object.hasOwn(saved, key)) { problems.push({ field: key, issue: "not returned by LGL, so it could not be verified" }); continue; }
      const ok = MONEY_FIELDS.has(key)
        ? Math.abs(Number(saved[key]) - sent) < 0.005
        : encode(norm(typeof saved[key] === "string" ? saved[key].trim() : saved[key])) === encode(norm(sent));
      if (!ok) problems.push({ field: key, sent, saved: saved[key] });
    }
    return problems;
  }

  async function apply({ confirmation_token: token, confirmed } = {}) {
    if (confirmed !== true) fail("Explicit approval of the preview is required before applying.");
    const plan = plans.get(token);
    if (!plan) fail("Unknown or already-used preview token. Prepare a fresh preview.");
    if (busy.has(plan.id)) fail("Another write for this constituent is running. No gift was sent.");
    busy.add(plan.id);
    plans.delete(token);
    try {
      await capacity(4);
      const notAfter = Date.now() + WRITE_WINDOW_MS;
      const current = await readState(read, plan.id);
      if (fingerprint(current) !== plan.fingerprint) {
        fail("The constituent or its gifts changed since the preview. No gift was sent. Prepare a fresh preview for review.");
      }
      const response = await post(plan.id, plan.payload, { notAfter });

      let gifts;
      try { gifts = await readGifts(read, plan.id); }
      catch {
        return { status: "verification_unavailable", constituent_id: plan.id, verified: false,
          ...(Number.isSafeInteger(response?.id) ? { gift_id: response.id } : {}),
          message: "The gift was sent, but the constituent's gifts could not be re-read. Do not repeat the write; check the constituent in LGL first." };
      }
      const before = new Set(plan.beforeIds);
      const added = gifts.filter(g => !before.has(g.id));
      const problems = [];
      const missing = plan.beforeIds.filter(gid => !gifts.some(g => g.id === gid));
      if (missing.length) problems.push({ issue: `existing gifts missing after the write: ${missing.join(", ")}` });
      if (added.length !== 1) problems.push({ issue: `expected exactly one new gift, found ${added.length}` });
      let saved = added.length === 1 ? added[0] : null;
      let full = null;
      if (saved) {
        try { full = await readFullGift(read, saved.id, plan.payload.received_date); }
        catch { full = null; }
        if (full) saved = full;
        else problems.push({ gift_id: saved.id, issue: "the new gift could not be read in full from LGL's gift search, so its fields could not be verified" });
      }
      if (full && full.constituent_id !== plan.id) {
        problems.push({ gift_id: full.id, issue: full.constituent_id == null
          ? "LGL's gift search did not say which constituent owns the new gift"
          : `LGL's gift search shows the new gift on constituent ${full.constituent_id}, not ${plan.id}` });
      }
      if (full) {
        const diff = compareGift(saved, plan.payload);
        if (diff.length) problems.push({ gift_id: saved.id, issue: "saved gift does not match the preview", fields: diff });
        if (Number.isSafeInteger(response?.id) && response.id !== saved.id) {
          problems.push({ issue: `LGL's response named gift ${response.id}, but the new gift on the constituent is ${saved.id}` });
        }
      }
      const verified = problems.length === 0;
      return {
        status: verified ? "created" : "verification_failed",
        constituent_id: plan.id,
        verified,
        ...(saved ? { gift: shapeSavedGift(saved), staff_app_url: `https://moragacommunity.littlegreenlight.com/gifts/${saved.id}` } : {}),
        ...(!verified ? {
          problems,
          message: "VERIFICATION FAILED: the gift was sent, but the saved data does not match the preview. Do not send it again. No retry or rollback was attempted; review the gift in LGL.",
        } : {}),
      };
    } finally { busy.delete(plan.id); }
  }

  return { preview, apply };
}

export const giftCreates = createGiftCreateService();
export const __testing = { localToday };
