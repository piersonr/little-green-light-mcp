import test from "node:test";
import assert from "node:assert/strict";
import { createConstituentCreateService, postConstituent } from "../constituent-creates.js";

process.env.LGL_API_KEY = "offline-test-key";
globalThis.fetch = async () => { throw new Error("Unexpected network call in an offline test"); };

const TYPES = {
  "/types/email_address_types": { items: [{ id: 1, name: "Home" }, { id: 2, name: "Work" }] },
  "/types/phone_number_types": { items: [{ id: 1, name: "Home" }, { id: 3, name: "Mobile" }] },
  "/types/street_address_types": { items: [{ id: 1, name: "Home" }, { id: 2, name: "Work" }] },
};

function fixture({ existing = [], misbehave = r => r, response, failWrite, expandSearch = true, inFlight = new Set(), beforePost } = {}) {
  const db = structuredClone(existing);
  const addresses = new Map();
  const writes = [];
  let nextId = 5000;
  const service = createConstituentCreateService({
    capacity: async () => {},
    inFlight,
    read: async (path, params) => {
      if (TYPES[path]) return structuredClone(TYPES[path]);
      if (path === "/constituents/search") {
        const [field, value] = params["q[]"].split("=");
        const v = value.toLowerCase();
        const items = db.filter(r => field === "eaddr"
          ? (r.email_addresses ?? []).some(e => e.address.toLowerCase() === v)
          : [r.first_name, r.last_name, r.org_name].some(n => (n ?? "").toLowerCase().includes(v)));
        const rows = structuredClone(items).map(r => (expandSearch ? r : (({ email_addresses, ...rest }) => rest)(r)));
        return { total_items: items.length, items: rows };
      }
      const m = path.match(/^\/constituents\/(\d+)(\/street_addresses)?$/);
      if (m) {
        const r = db.find(x => x.id === Number(m[1]));
        if (m[2]) { const list = addresses.get(r.id) ?? []; return { total_items: list.length, items: structuredClone(list) }; }
        return structuredClone(r);
      }
      throw new Error(`unexpected read ${path}`);
    },
    post: async (body, options) => {
      assert.ok(Number.isFinite(options.notAfter));
      if (beforePost) await beforePost();
      writes.push(structuredClone(body));
      if (failWrite) throw failWrite;
      const { street_addresses = [], ...rest } = body;
      const id = nextId++;
      const record = misbehave({ id, addressee: `${body.first_name} ${body.last_name}`, salutation: body.first_name,
        middle_name: null, ...rest, email_addresses: body.email_addresses.map((e, i) => ({ id: i + 1, ...e })) });
      db.push(record);
      addresses.set(id, street_addresses.map((a, i) => ({ id: 70 + i, country: null, ...a })));
      return response === undefined ? { id } : response;
    },
  });
  return { ...service, writes, db };
}
const susan = { first_name: "Susan", last_name: "Skilton", email: "SKSkilton@gmail.com",
  address: { street: "285 Calle la Montana", city: "Moraga", state: "CA", postal_code: "94556-1609" } };
const apply = (s, p) => s.apply({ confirmation_token: p.confirmation_token, confirmed: true });

test("previews and creates an individual with email and address, then verifies", async () => {
  const s = fixture({ existing: [{ id: 1, is_org: false, first_name: "Dave", last_name: "Trotter", email_addresses: [] }] });
  const p = await s.preview(susan);
  assert.equal(p.status, "preview");
  assert.deepEqual(p.request.body, {
    is_org: false, first_name: "Susan", last_name: "Skilton",
    email_addresses: [{ address: "skskilton@gmail.com", email_address_type_id: 1, is_preferred: true, not_current: false }],
    street_addresses: [{ street: "285 Calle la Montana", city: "Moraga", state: "CA", postal_code: "94556-1609",
      street_address_type_id: 1, is_preferred: true, not_current: false }],
  });
  assert.ok(p.notes.some(n => /generate addressee and salutation/.test(n)));
  assert.equal(s.writes.length, 0);
  const r = await apply(s, p);
  assert.equal(r.verified, true, JSON.stringify(r));
  assert.equal(r.id, 5000);
  assert.equal(r.addressee, "Susan Skilton");
});

test("finds the new record by search when LGL's response has no id", async () => {
  const s = fixture({ response: null });
  const r = await apply(s, await s.preview(susan));
  assert.equal(r.verified, true, JSON.stringify(r));
  assert.equal(r.id, 5000);
});

test("refuses a likely duplicate by name or email unless allowed", async () => {
  const byName = fixture({ existing: [{ id: 9, is_org: false, first_name: "susan", last_name: "skilton", email_addresses: [] }] });
  const p = await byName.preview(susan);
  assert.equal(p.status, "possible_duplicate");
  assert.equal(p.matching_constituents[0].id, 9);
  assert.equal(p.confirmation_token, undefined);
  const byEmail = fixture({ existing: [{ id: 10, is_org: false, first_name: "Sue", last_name: "Kaiser",
    email_addresses: [{ address: "skskilton@gmail.com" }] }] });
  assert.equal((await byEmail.preview(susan)).status, "possible_duplicate");
  assert.equal((await byEmail.preview({ ...susan, allow_possible_duplicate: true })).status, "preview");
});

test("an email match counts as a duplicate even when search rows come back without email lists", async () => {
  const s = fixture({ expandSearch: false, existing: [{ id: 12, is_org: false, first_name: "Sue", last_name: "Kaiser",
    email_addresses: [{ address: "skskilton@gmail.com" }] }] });
  const p = await s.preview(susan);
  assert.equal(p.status, "possible_duplicate");
  assert.equal(p.matching_constituents[0].id, 12);
});

test("refuses to create when an existing similar record is edited into a match after the preview", async () => {
  const s = fixture({ existing: [{ id: 8, is_org: false, first_name: "Anna", last_name: "Skilton", email_addresses: [] }] });
  const p = await s.preview(susan);
  assert.equal(p.status, "preview");
  s.db.find(r => r.id === 8).first_name = "Susan";
  await assert.rejects(apply(s, p), /changed since the preview/);
  assert.equal(s.writes.length, 0);
});

test("concurrent creates for different names sharing one email send only one POST", async () => {
  const shared = new Set();
  let release;
  const gate = new Promise(r => { release = r; });
  const s = fixture({ inFlight: shared, beforePost: () => gate });
  const a = await s.preview(susan);
  const b = await s.preview({ ...susan, first_name: "Suzanne" });
  const results = Promise.allSettled([apply(s, a), apply(s, b)]);
  release();
  const [first, second] = await results;
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "rejected");
  assert.match(second.reason.message, /already running/);
  assert.equal(s.writes.length, 1);
});

test("refuses to create when matches changed after the preview", async () => {
  const s = fixture();
  const p = await s.preview(susan);
  s.db.push({ id: 11, is_org: false, first_name: "Susan", last_name: "Skilton", email_addresses: [] });
  await assert.rejects(apply(s, p), /changed since the preview/);
  assert.equal(s.writes.length, 0);
});

test("validates names, email, phone and the split address before any read", async () => {
  const s = fixture();
  await assert.rejects(s.preview({ first_name: "Susan" }), /first_name and last_name/);
  await assert.rejects(s.preview({ is_org: true }), /org_name/);
  await assert.rejects(s.preview({ ...susan, org_name: "Acme" }), /employer/);
  await assert.rejects(s.preview({ ...susan, email: "not-an-email" }), /not an email/);
  await assert.rejects(s.preview({ ...susan, phone: "555" }), /not a phone/);
  await assert.rejects(s.preview({ ...susan, address: { street: "285 Calle la Montana, Moraga CA 94556", city: "Moraga", state: "CA", postal_code: "94556" } }), /city, state or ZIP/);
  await assert.rejects(s.preview({ ...susan, email_type: "Personal" }), /no email type named 'Personal'/);
});

test("reports a saved record that differs from the preview", async () => {
  const s = fixture({ misbehave: r => ({ ...r, last_name: "Skilten" }) });
  const r = await apply(s, await s.preview(susan));
  assert.equal(r.verified, false);
  assert.ok(r.problems.some(p => p.field === "last_name"));
});

test("tokens are one-use, need confirmed: true, and failed writes are not retried", async () => {
  const s = fixture();
  const p = await s.preview(susan);
  await assert.rejects(s.apply({ confirmation_token: p.confirmation_token, confirmed: false }), /Explicit approval/);
  await apply(s, p);
  await assert.rejects(apply(s, p), /already-used/);
  const f = fixture({ failWrite: new Error("HTTP 422") });
  await assert.rejects(apply(f, await f.preview(susan)), /HTTP 422/);
  assert.equal(f.writes.length, 1);
});

test("postConstituent refuses fields outside the whitelist and missing flags", async () => {
  const later = { notAfter: Date.now() + 1000 };
  await assert.rejects(postConstituent({ is_org: false, first_name: "A", last_name: "B", groups: [1] }, later), /outside the permitted/);
  await assert.rejects(postConstituent({ is_org: false, first_name: "A", last_name: "B",
    email_addresses: [{ address: "a@b.co", email_address_type_id: 1 }] }, later), /is_preferred and not_current/);
  await assert.rejects(postConstituent({ first_name: "A", last_name: "B", email_addresses: [] }, later), /is_org/);
});
