#!/usr/bin/env node
// Little Green Light MCP: lookups are read-only. Separate preview/apply pairs
// permit only name edits and street-address edits on existing constituents,
// creating a new constituent, and adding a gift to an existing constituent.
// Native Stewards are not exposed by the published LGL API.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { request, getList, getAllList, getCachedLookup, LglError } from "./lgl.js";
import { shapeConstituent, shapeGift, shapeLookup, summarizeGiving, truncationNote } from "./shape.js";
import { nameUpdates, NAME_FIELDS } from "./name-updates.js";
import { addressUpdates, ACTIONS, ADDRESS_TYPES } from "./address-updates.js";
import { giftCreates } from "./gift-creates.js";
import { constituentCreates } from "./constituent-creates.js";

const server = new McpServer({
  name: "lgl-mcp",
  version: "0.4.0",
  title: "Little Green Light (lookups, name and address updates, new constituents and gifts)",
});

// --- shared helpers ----------------------------------------------------

function textResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function errorResult(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Wrap a handler so LglError produces a legible tool error instead of a stack trace. */
function safe(handler) {
  return async (args) => {
    try {
      return await handler(args);
    } catch (err) {
      if (err instanceof LglError) return errorResult(err.message);
      return errorResult(`Unexpected error: ${err.message}`);
    }
  };
}

const verboseParam = z
  .boolean()
  .optional()
  .describe("Return the full, untrimmed LGL object instead of the compact summary.");

const paginationParams = {
  limit: z.number().int().min(1).max(100).optional().describe("Max results (default 25, max 100)."),
  offset: z.number().int().min(0).optional().describe("Number of results to skip, for paging."),
};

function paginatedResult(items, shapeFn, verbose, meta) {
  // truncationNote wants {total, returned, limit, offset}; `meta` (the
  // getList() result) carries `items` instead of `returned` — bridge that
  // here rather than relying on a field that was never actually present.
  const note = truncationNote({ ...meta, returned: items.length });
  return textResult({
    results: items.map((item) => shapeFn(item, { verbose })),
    ...(note ? { note } : {}),
  });
}

// --- cached lookups: funds, appeals, gift categories, gift types -------

const LOOKUPS = [
  { name: "list_funds", path: "/funds", noun: "funds" },
  { name: "list_appeals", path: "/appeals", noun: "appeals" },
  { name: "list_gift_categories", path: "/gift_categories", noun: "gift categories" },
  { name: "list_gift_types", path: "/gift_types", noun: "gift types" },
  { name: "list_payment_types", path: "/payment_types", noun: "payment types" },
  { name: "list_campaigns", path: "/campaigns", noun: "campaigns" },
];

for (const { name, path, noun } of LOOKUPS) {
  server.registerTool(
    name,
    {
      title: name,
      description:
        `List all ${noun} configured in LGL. Small, rarely-changing reference ` +
        `data — cached for this session after the first call.`,
      inputSchema: { verbose: verboseParam },
    },
    safe(async ({ verbose }) => {
      const { items, total, truncated } = await getCachedLookup(path);
      return textResult({
        results: items.map((item) => shapeLookup(item, { verbose })),
        ...(truncated
          ? { note: `Showing ${items.length} of ${total} total — this list exceeds the cached page size.` }
          : {}),
      });
    }),
  );
}

// --- constituents --------------------------------------------------------

// LGL's /constituents/search takes q[]=field=value pairs, not free text —
// confirmed against a live account (2026-08-18). "name=brady" is LGL's own
// documented example; "eaddr" for email was undocumented and found by
// probing the live API (guesses like "email"/"email_address" 400).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

server.registerTool(
  "search_constituents",
  {
    title: "search_constituents",
    description:
      "Search LGL constituents by name or email address. Returns a compact " +
      "summary per match (name, email, phone, city/state). Giving totals are " +
      "not included — use get_constituent for those. Pass verbose:true for " +
      "the full record.",
    inputSchema: {
      query: z
        .string()
        .min(1)
        .describe("A name (e.g. 'Pierson') or an email address to match exactly."),
      verbose: verboseParam,
      ...paginationParams,
    },
  },
  safe(async ({ query, verbose, limit, offset }) => {
    const field = EMAIL_RE.test(query) ? "eaddr" : "name";
    const list = await getList("/constituents/search", {
      "q[]": `${field}=${query}`,
      limit,
      offset,
    });
    return paginatedResult(list.items, shapeConstituent, verbose, list);
  }),
);

server.registerTool(
  "get_constituent",
  {
    title: "get_constituent",
    description: "Fetch one constituent's profile by LGL id, including giving totals computed from the full gift history.",
    inputSchema: {
      id: z.union([z.string(), z.number()]).describe("LGL constituent id."),
      verbose: verboseParam,
    },
  },
  safe(async ({ id, verbose }) => {
    const raw = await request(`/constituents/${id}`);
    if (verbose) return textResult(shapeConstituent(raw, { verbose }));

    // LGL doesn't return giving totals on the constituent object itself —
    // compute them from that constituent's own gift history, paged to
    // completion (getAllList has a high safety cap and reports truncated).
    const giftsPage = await getAllList(`/constituents/${id}/gifts`);
    const giving = summarizeGiving(giftsPage.items, {
      totalCount: giftsPage.total,
      sampledCount: giftsPage.items.length,
    });
    return textResult(shapeConstituent(raw, { verbose, giving }));
  }),
);

server.registerTool(
  "get_constituent_gifts",
  {
    title: "get_constituent_gifts",
    description: "List the giving history for one constituent, most recent first.",
    inputSchema: {
      id: z.union([z.string(), z.number()]).describe("LGL constituent id."),
      verbose: verboseParam,
      ...paginationParams,
    },
  },
  safe(async ({ id, verbose, limit, offset }) => {
    const list = await getList(`/constituents/${id}/gifts`, { limit, offset });
    return paginatedResult(list.items, shapeGift, verbose, list);
  }),
);

// --- narrowly scoped constituent name updates ------------------------------

server.registerTool(
  "preview_constituent_name_update",
  {
    title: "Preview a prospect name change",
    description:
      "Read an existing constituent and preview exact name-field changes. " +
      "Returns a one-use confirmation token. Does not write. Show the preview " +
      "to the user and obtain approval before applying it, including any " +
      "expected_side_effects (fields LGL changes on its own, such as alt_addressee " +
      "following a new addressee). Native steward " +
      "assignments are not supported by LGL's published API.",
    inputSchema: {
      id: z.union([z.string().regex(/^[1-9]\d*$/), z.number().int().positive()]),
      changes: z.object(Object.fromEntries(NAME_FIELDS.map(field => [
        field, z.string().max(250).optional(),
      ]))).strict().describe("Only the explicitly requested name fields. Blank strings explicitly clear a field."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  safe(async args => textResult(await nameUpdates.preview(args))),
);

server.registerTool(
  "apply_constituent_name_update",
  {
    title: "Apply an approved prospect name change",
    description:
      "Write only the name changes in an approved preview for one existing " +
      "constituent. Requires explicit user approval of that preview. Re-reads " +
      "the record first, refuses stale previews, sends one name-only PATCH " +
      "without retries, then re-reads and verifies the saved names and other " +
      "profile fields. A predicted side effect (such as alt_addressee) passes " +
      "only at its predicted value; if it did not happen, the result lists it " +
      "under side_effects_not_observed, which should be shown to the user. " +
      "Does not create constituents or edit stewards, contact " +
      "information, gifts, groups, notes, or relationships.",
    inputSchema: {
      confirmation_token: z.string().regex(/^[a-f0-9]{48}$/),
      confirmed: z.literal(true).describe("True only after the user approves the exact preview."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  safe(async args => {
    const result = await nameUpdates.apply(args);
    return { ...textResult(result), ...(result.verified === false ? { isError: true } : {}) };
  }),
);

// --- narrowly scoped street-address updates --------------------------------

server.registerTool(
  "list_constituent_addresses",
  {
    title: "List a constituent's street addresses",
    description:
      "Read-only. Every street address on one constituent with its address id, " +
      "street, city, state, postal_code, country, address type, preferred flag " +
      "and not_current (inactive) flag.",
    inputSchema: { id: z.union([z.string().regex(/^[1-9]\d*$/), z.number().int().positive()]) },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  safe(async args => textResult(await addressUpdates.list(args))),
);

server.registerTool(
  "preview_constituent_address_update",
  {
    title: "Preview a street-address change",
    description:
      "Does not write. Re-reads the constituent and previews one address change: " +
      "'add' a new US address (optionally make_preferred), 'update' fields on one " +
      "existing address by address_id (optionally make_preferred: true), or " +
      "'mark_inactive' to set not_current on one address by address_id. Shows " +
      "current addresses next to the exact result and returns a one-use " +
      "confirmation token. Show the preview to the user and obtain approval " +
      "before applying. A preferred address cannot be marked inactive while " +
      "other addresses exist; make the right address preferred first. Deleting " +
      "addresses is not supported.",
    inputSchema: {
      id: z.union([z.string().regex(/^[1-9]\d*$/), z.number().int().positive()]).describe("LGL constituent id."),
      action: z.enum(ACTIONS),
      address_id: z.union([z.string().regex(/^[1-9]\d*$/), z.number().int().positive()]).optional()
        .describe("Required for update and mark_inactive."),
      address: z.object({
        street: z.string().max(250).optional().describe("Street lines only; never city/state/ZIP. Use a newline for a second line."),
        city: z.string().max(100).optional(),
        state: z.string().max(30).optional().describe("Two-letter US state or territory code."),
        postal_code: z.string().max(10).optional().describe("12345 or 12345-6789."),
        address_type: z.enum(ADDRESS_TYPES).optional().describe("Defaults to Home for a new address."),
      }).strict().optional().describe("For add (street, city, state, postal_code required) or update (only fields to change)."),
      make_preferred: z.boolean().optional().describe("add/update only: make this the preferred address."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  safe(async args => textResult(await addressUpdates.preview(args))),
);

server.registerTool(
  "apply_constituent_address_update",
  {
    title: "Apply an approved street-address change",
    description:
      "Write the single address change in an approved preview. Requires explicit " +
      "user approval of that preview. Re-reads the constituent and its addresses " +
      "first and refuses if anything changed, sends exactly one POST or PATCH " +
      "without retries, then re-reads and verifies the saved address, every " +
      "other address and the profile fields. Never deletes addresses or edits " +
      "gifts, emails, phones, groups, notes or relationships.",
    inputSchema: {
      confirmation_token: z.string().regex(/^[a-f0-9]{48}$/),
      confirmed: z.literal(true).describe("True only after the user approves the exact preview."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  safe(async args => {
    const result = await addressUpdates.apply(args);
    return { ...textResult(result), ...(result.verified === false ? { isError: true } : {}) };
  }),
);

// --- new constituents --------------------------------------------------------

const idParam = z.union([z.string().regex(/^[1-9]\d*$/), z.number().int().positive()]);
const nameText = z.string().max(250).optional();

server.registerTool(
  "preview_create_constituent",
  {
    title: "Preview a new constituent",
    description:
      "Does not write. Searches LGL for the same name and email first; if a likely match " +
      "exists it returns possible_duplicate instead of a preview (use the existing record, " +
      "or pass allow_possible_duplicate: true once the user confirms it is a different " +
      "person). Otherwise previews one new individual (first_name and last_name) or " +
      "organization (is_org: true, org_name), with an optional email, phone and one US " +
      "street address (street, city, state, postal_code in separate fields; becomes " +
      "preferred). Returns a one-use confirmation token. Show the preview to the user and " +
      "obtain approval before applying. LGL generates addressee and salutation once at " +
      "creation when they are omitted.",
    inputSchema: {
      is_org: z.boolean().optional(),
      prefix: nameText, first_name: nameText, middle_name: nameText, last_name: nameText, suffix: nameText,
      spouse_name: nameText.describe("Spouse's name as text; does not create or link a record."),
      org_name: nameText.describe("Organizations only."),
      addressee: nameText.describe("e.g. 'Susan Skilton & John Kaiser'. Omit to let LGL generate it."),
      salutation: nameText.describe("e.g. 'Susan'. Omit to let LGL generate it."),
      email: z.string().max(250).optional(),
      email_type: z.string().max(50).optional().describe("LGL email type name; default Home."),
      phone: z.string().max(30).optional(),
      phone_type: z.string().max(50).optional().describe("LGL phone type name; default Home."),
      address: z.object({
        street: z.string().max(250).describe("Street lines only; never city/state/ZIP."),
        city: z.string().max(100),
        state: z.string().max(30).describe("Two-letter US state code."),
        postal_code: z.string().max(10),
        address_type: z.enum(ADDRESS_TYPES).optional(),
      }).strict().optional(),
      allow_possible_duplicate: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  safe(async args => textResult(await constituentCreates.preview(args))),
);

server.registerTool(
  "apply_create_constituent",
  {
    title: "Create an approved new constituent",
    description:
      "Create the one constituent in an approved preview. Requires explicit user approval " +
      "of that preview. Re-runs the duplicate search and refuses if its results changed, " +
      "sends exactly one POST without retries, then re-reads and verifies the names, " +
      "email, phone and address. Returns the new constituent id.",
    inputSchema: {
      confirmation_token: z.string().regex(/^[a-f0-9]{48}$/),
      confirmed: z.literal(true).describe("True only after the user approves the exact preview."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  safe(async args => {
    const result = await constituentCreates.apply(args);
    return { ...textResult(result), ...(result.verified === false ? { isError: true } : {}) };
  }),
);

// --- new gifts ----------------------------------------------------------------

const refParam = z.union([z.string().min(1).max(250), z.number().int().positive()]);

server.registerTool(
  "preview_add_gift",
  {
    title: "Preview a new gift",
    description:
      "Does not write. Previews one gift on an existing constituent. fund, appeal, " +
      "campaign, gift_type (default Gift), gift_category (default Donation) and " +
      "payment_type take an LGL id or an exact name (see the list_* tools). Record the " +
      "gross amount. If the constituent already has a gift with the same amount and date " +
      "(or check number) it returns possible_duplicate instead; pass allow_duplicate: true " +
      "only after the user confirms it is a separate gift. Returns a one-use confirmation " +
      "token. Show the preview to the user and obtain approval before applying. Does not " +
      "set gift custom fields, soft credits, acknowledgement templates or Stewards.",
    inputSchema: {
      constituent_id: idParam,
      amount: z.number().positive().describe("Gross gift amount in dollars."),
      gift_date: z.string().describe("YYYY-MM-DD: the date on the check or payment."),
      deposit_date: z.string().optional().describe("YYYY-MM-DD, when deposited."),
      deposited_amount: z.number().positive().optional(),
      deductible_amount: z.number().positive().optional(),
      fund: refParam,
      appeal: refParam.optional(),
      campaign: refParam.optional(),
      gift_type: refParam.optional(),
      gift_category: refParam.optional(),
      payment_type: refParam.optional(),
      check_number: z.union([z.string().max(50), z.number().int().nonnegative()]).optional(),
      note: z.string().max(2000).optional(),
      allow_duplicate: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  safe(async args => textResult(await giftCreates.preview(args))),
);

server.registerTool(
  "apply_add_gift",
  {
    title: "Add an approved gift",
    description:
      "Add the one gift in an approved preview. Requires explicit user approval of that " +
      "preview. Re-reads the constituent and its gifts and refuses if anything changed, " +
      "sends exactly one POST without retries, then re-reads the gifts and verifies " +
      "exactly one new gift matching the preview. Never edits or deletes existing gifts.",
    inputSchema: {
      confirmation_token: z.string().regex(/^[a-f0-9]{48}$/),
      confirmed: z.literal(true).describe("True only after the user approves the exact preview."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  safe(async args => {
    const result = await giftCreates.apply(args);
    return { ...textResult(result), ...(result.verified === false ? { isError: true } : {}) };
  }),
);

// --- gifts -----------------------------------------------------------------

// Confirmed against a live account (2026-08-18): date_from/date_to are real
// filters (an out-of-range date zeroes total_items). fund_id, fund, fund_ids,
// campaign_id, amount_from/amount_to were all tried and rejected as unknown
// query parameters — LGL does not appear to expose fund/amount filtering on
// this endpoint, so it's left out here rather than silently ignored.
server.registerTool(
  "search_gifts",
  {
    title: "search_gifts",
    description:
      "Search gifts across all constituents by date range. Useful for totals " +
      "and reconciliation questions (e.g. 'gifts in 2025'). Fund/amount " +
      "filtering isn't exposed by LGL's search endpoint — filter the results " +
      "client-side if needed.",
    inputSchema: {
      from_date: z.string().optional().describe("YYYY-MM-DD, inclusive."),
      to_date: z.string().optional().describe("YYYY-MM-DD, inclusive."),
      verbose: verboseParam,
      ...paginationParams,
    },
  },
  safe(async ({ from_date, to_date, verbose, limit, offset }) => {
    const terms = [];
    if (from_date) terms.push(`date_from=${from_date}`);
    if (to_date) terms.push(`date_to=${to_date}`);

    const list = await getList("/gifts/search", {
      ...(terms.length ? { "q[]": terms } : {}),
      // Confirmed against the live API: this is how a donor's name ends up
      // on the gift row at all — without it, constituent_name is always
      // empty (LGL doesn't nest a constituent object in the gift response).
      expand: "first_name,last_name,org_name",
      limit,
      offset,
    });
    return paginatedResult(list.items, shapeGift, verbose, list);
  }),
);

// --- run ---------------------------------------------------------------

const transport = new StdioServerTransport();
await server.connect(transport);
