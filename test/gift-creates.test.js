import test from "node:test";
import assert from "node:assert/strict";
import { createGiftCreateService, postGift } from "../gift-creates.js";

process.env.LGL_API_KEY = "offline-test-key";
globalThis.fetch = async () => { throw new Error("Unexpected network call in an offline test"); };

const LOOKUPS = {
  "/gift_types": { items: [{ id: 1, name: "Gift" }, { id: 7, name: "Pledge" }] },
  "/gift_categories": { items: [{ id: 6004, display_name: "Donation" }] },
  "/funds": { items: [{ id: 2454, name: "Shades" }, { id: 2459, name: "General Fund" }] },
  "/appeals": { items: [{ id: 2984, name: "Shades" }, { id: 3004, name: "Website Donation" }] },
  "/campaigns": { items: [{ id: 844, name: "Shades for All Access Playground" }] },
  "/payment_types": { items: [{ id: 1529, name: "Check" }, { id: 1534, name: "Credit Card" }] },
};

// The constituent gift list returns compact rows; full gifts only come from
// /gifts/search, as on the live account.
const compact = g => ({ id: g.id, constituent_id: g.constituent_id, gift_type_id: g.gift_type_id ?? 1,
  gift_type_name: g.gift_type_name ?? "Gift", amount: Number(g.received_amount), date: g.received_date });

function fixture({ gifts = [], misbehave = g => g, failWrite, response, searchMisses = false } = {}) {
  const state = { gifts: structuredClone(gifts), record: { id: 42, is_org: false, first_name: "Susan", last_name: "Example", updated_at: "u", categories: [] } };
  const writes = [];
  let nextId = 900;
  const service = createGiftCreateService({
    today: () => "2026-12-13",
    capacity: async () => {},
    locks: new Set(),
    read: async (path, params) => {
      if (LOOKUPS[path]) return structuredClone(LOOKUPS[path]);
      if (path === "/constituents/42") return structuredClone(state.record);
      if (path === "/constituents/42/gifts") {
        const items = state.gifts.slice(params.offset, params.offset + params.limit).map(compact);
        return { total_items: state.gifts.length, items };
      }
      if (path === "/gifts/search") {
        const [from, to] = params["q[]"].map(t => t.split("=")[1]);
        const all = searchMisses ? [] : state.gifts.filter(g => g.received_date >= from && g.received_date <= to);
        return { total_items: all.length, items: structuredClone(all.slice(params.offset, params.offset + params.limit)) };
      }
      throw new Error(`unexpected read ${path}`);
    },
    post: async (id, body, options) => {
      assert.ok(Number.isFinite(options.notAfter));
      writes.push({ id, body: structuredClone(body) });
      if (failWrite) throw failWrite;
      const { gift_type_name, ...rest } = body;
      const saved = misbehave({ id: nextId++, constituent_id: id, gift_type_name, fund_name: null,
        deductible_amount: body.received_amount, ...rest });
      state.gifts.push(saved);
      return response === undefined ? { id: saved.id } : response;
    },
  });
  return { ...service, writes, state };
}
const ok = { constituent_id: 42, amount: 1000, gift_date: "2026-12-10", deposit_date: "2026-12-13",
  fund: "Shades", appeal: "Shades", campaign: 844, payment_type: "check", check_number: 128 };
const apply = (s, p) => s.apply({ confirmation_token: p.confirmation_token, confirmed: true });

test("previews a check gift with names resolved to ids, then creates and verifies it", async () => {
  const s = fixture();
  const p = await s.preview(ok);
  assert.equal(p.status, "preview");
  assert.deepEqual(p.request.body, {
    gift_type_id: 1, gift_type_name: "Gift", gift_category_id: 6004, fund_id: 2454, appeal_id: 2984,
    campaign_id: 844, received_amount: 1000, received_date: "2026-12-10", deposit_date: "2026-12-13",
    payment_type_id: 1529, check_number: "128",
  });
  assert.equal(p.gift.fund, "Shades (2454)");
  assert.equal(s.writes.length, 0);
  const r = await apply(s, p);
  assert.equal(r.verified, true, JSON.stringify(r));
  assert.equal(r.status, "created");
  assert.equal(r.gift.id, 900);
  assert.equal(s.writes.length, 1);
});

test("refuses a likely duplicate from the compact gift list unless allowed", async () => {
  const s = fixture({ gifts: [{ id: 5, received_amount: "1000.0", received_date: "2026-12-10" }] });
  const p = await s.preview(ok);
  assert.equal(p.status, "possible_duplicate");
  assert.equal(p.confirmation_token, undefined);
  assert.equal(p.matching_gifts[0].received_amount, 1000);
  const again = await s.preview({ ...ok, allow_duplicate: true });
  assert.equal(again.status, "preview");
});

test("a background Giving Status update does not void the preview", async () => {
  const s = fixture();
  const p = await s.preview(ok);
  s.state.record.categories = [{ id: 1379, name: "Giving Status", keywords: [{ id: 13114, name: "Non Donor" }] }];
  const r = await apply(s, p);
  assert.equal(r.verified, true, JSON.stringify(r));
});

test("a name change still voids the preview", async () => {
  const s = fixture();
  const p = await s.preview(ok);
  s.state.record.last_name = "Changed";
  await assert.rejects(apply(s, p), /changed since the preview/);
  assert.equal(s.writes.length, 0);
});

test("verification fails when the full gift has a different or missing owner", async () => {
  for (const [owner, pattern] of [[99, /constituent 99, not 42/], [undefined, /did not say which constituent/]]) {
    const s = fixture({ misbehave: g => ({ ...g, constituent_id: owner }) });
    const r = await apply(s, await s.preview(ok));
    assert.equal(r.verified, false, JSON.stringify(r));
    assert.ok(r.problems.some(p => pattern.test(p.issue)), JSON.stringify(r.problems));
  }
});

test("verification reads the full gift from gift search and fails if it is not there", async () => {
  const s = fixture({ searchMisses: true });
  const r = await apply(s, await s.preview(ok));
  assert.equal(r.verified, false);
  assert.match(r.problems[0].issue, /could not be read in full/);
  assert.equal(s.writes.length, 1);
});

test("validates amounts, dates and references before reading the constituent", async () => {
  const s = fixture();
  await assert.rejects(s.preview({ ...ok, amount: 10.005 }), /two decimal/);
  await assert.rejects(s.preview({ ...ok, amount: -5 }), /positive/);
  await assert.rejects(s.preview({ ...ok, gift_date: "2026-02-30" }), /real date/);
  await assert.rejects(s.preview({ ...ok, gift_date: "2026-12-20" }), /future/);
  await assert.rejects(s.preview({ ...ok, deposit_date: "2026-12-01" }), /before gift_date/);
  await assert.rejects(s.preview({ ...ok, fund: undefined }), /fund is required/);
  await assert.rejects(s.preview({ ...ok, fund: "Shade" }), /No fund matches/);
  await assert.rejects(s.preview({ ...ok, constituent_id: "42; drop" }), /exact LGL constituent/);
});

test("tokens are one-use and require confirmed: true", async () => {
  const s = fixture();
  const p = await s.preview(ok);
  await assert.rejects(s.apply({ confirmation_token: p.confirmation_token, confirmed: false }), /Explicit approval/);
  await apply(s, p);
  await assert.rejects(apply(s, p), /already-used/);
  assert.equal(s.writes.length, 1);
});

test("refuses to send when gifts changed after the preview", async () => {
  const s = fixture();
  const p = await s.preview(ok);
  s.state.gifts.push({ id: 77, received_amount: 50, received_date: "2026-12-12" });
  await assert.rejects(apply(s, p), /changed since the preview/);
  assert.equal(s.writes.length, 0);
});

test("reports a saved gift that differs from the preview", async () => {
  const s = fixture({ misbehave: g => ({ ...g, fund_id: 2459 }) });
  const r = await apply(s, await s.preview(ok));
  assert.equal(r.verified, false);
  assert.equal(r.status, "verification_failed");
  assert.ok(r.problems[0].fields.some(f => f.field === "fund_id"));
});

test("a field LGL does not return fails verification rather than passing silently", async () => {
  const s = fixture({ misbehave: ({ check_number, ...g }) => g });
  const r = await apply(s, await s.preview(ok));
  assert.equal(r.verified, false);
  assert.ok(r.problems[0].fields.some(f => f.field === "check_number"));
});

test("a failed write is not retried", async () => {
  const s = fixture({ failWrite: new Error("HTTP 500") });
  await assert.rejects(apply(s, await s.preview(ok)), /HTTP 500/);
  assert.equal(s.writes.length, 1);
});

test("postGift refuses fields outside the gift whitelist and missing deadlines", async () => {
  const body = { gift_type_id: 1, gift_type_name: "Gift", received_amount: 1, received_date: "2026-12-10", fund_id: 2454 };
  await assert.rejects(postGift(42, { ...body, constituent_id: 9 }, { notAfter: Date.now() + 1000 }), /outside the permitted/);
  await assert.rejects(postGift(42, { ...body, fund_id: undefined }, { notAfter: Date.now() + 1000 }), /must send fund_id/);
  await assert.rejects(postGift(42, body, {}), /deadline/);
});
