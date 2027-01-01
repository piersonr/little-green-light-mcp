# Agent Rules — Little Green Light (MCF)

Operating knowledge for working against the Moraga Community Foundation's Little
Green Light account. Everything here was verified against the live account on
**2026-10-14** unless noted. Re-verify before relying on an id or a behavior.

## Writes are confined to four previewed modules

`lgl.js` exposes only a GET request function. The only write transports are
`name-updates.js` (name fields), `address-updates.js` (street addresses: add,
update, mark not current), `constituent-creates.js` (one new constituent, with
optional email, phone and street address) and `gift-creates.js` (one new gift on
an existing constituent). All four require a preview, an approved one-use token,
one write with no retries and a verifying re-read. The two create modules also
refuse a preview while a likely duplicate exists (same name or email; same gift
amount and date, or check number) unless the caller confirms it is distinct.
Run `npm run audit:safety` after any change. Other writes belong in a one-off
script outside this repo, or in the `mcf-peer-fundraising` WordPress plugin,
which owns the automated write path.

The create endpoints were first used live on 2026-12-13 (constituent 948209,
gift 906679). Confirmed then:

- `POST /constituents` with nested `email_addresses` and `street_addresses`
  creates the record in one call and returns its id. Addressee, salutation,
  `alt_*` and `annual_report_name` were generated from the first and last name
  (the middle name was left out of them).
- LGL sets `categories` (Giving Status) in the background seconds after a
  create, and again after a gift posts. The gift tool leaves `categories` out
  of its stale check for that reason.
- `POST /constituents/{id}/gifts` saved every field sent, including
  `deposit_date`, `check_number` and `note`; LGL filled `deductible_amount` and
  `deposited_amount` with the received amount.
- **`GET /constituents/{id}/gifts` returns compact rows only**: `id`,
  `gift_type_id`, `gift_type_name`, `amount`, `date`. No fund, payment type,
  check number or note. The full gift comes from `/gifts/search` (by date),
  where `*_name` fields are null unless expanded but every `*_id` is present.
  The gift tool verifies against the search result.

Not supported by the gift tool: gift custom fields (Referral source, Referring
board member), soft credits, ack templates, and native Stewards.

## Deletions are Rob's to perform

Never delete LGL records — constituents, gifts, addresses, groups. Surface what
should go, with ids and exact text, and let Rob act. This holds even when he
asks directly.

**Never use Bulk edit → Delete constituents to clean up addresses.** It erases
the donors and everything attached: gifts, notes, tasks, event attendance.
Deleting a street address is safe by contrast — gifts carry `constituent_id` and
have no reference to an address.

## API behaviors that have already caused damage

- **A PATCH to `/street_addresses/{id}` that omits `is_preferred` and
  `not_current` silently flips an Inactive address to active *and* preferred.**
  Sending only street/city/state/postal_code did this to 4 records during the
  October address cleanup. Always send both flags explicitly, and re-read the
  record afterward — nothing in the response signals the change.
- **Unsetting `is_preferred` promotes another address automatically.** Clearing
  the preferred flag on one address made a second junk address preferred on the
  same constituent. Re-read the whole constituent after any flag change.
- **`PATCH /gifts/{id}` with `ack_template_name` returned HTTP 200 and did not
  change the value.** Do not trust a 200 here; verify by re-reading the gift.
- **Changing `addressee` also changes `alt_addressee` when the two matched.**
  Observed 2026-11-20 on an organization: a PATCH that sent only `addressee`
  left `alt_addressee` equal to the new value, after it had equalled the old one.
  `annual_report_name`, which also matched the old addressee, did not change.
  The name tools predict this copy in the preview and verify it. Not yet observed
  on an individual, or when `alt_addressee` differed beforehand.
- **There is no `GET /gifts` collection** — it 404s. Use
  `/gifts/search?q[]=date_from=YYYY-MM-DD`, which is also the only way to page
  the whole gift history.
- `expand=street_addresses` works on the `/constituents` list, so the entire
  account's addresses come back in two calls rather than one per constituent.
- Rate limit is 300 calls per 5 minutes, shared across concurrent scripts.

## Data conventions for this account

- **Never write a single-line address.** Street, city, state and postal code go
  in their own fields. 327 records had to be split in October because the
  original import jammed everything into `street`, which printed a bare comma
  where the city line belonged on acknowledgement letters.
- Leave `country` blank for US addresses; every existing record does.
- Record the **gross** gift amount. Donors who cover processing fees produce
  amounts like $102.53, and staff have always recorded what the donor paid.
- Do not overwrite `addressee`, `salutation` or name fields on an existing
  constituent from an incoming payment or form. LGL Forms has "Do not update
  constituent name information" ticked for this reason; 330 addressee records
  were cleaned up in October and a donor typing "bob" at checkout should not
  undo that.
- Addressee and salutation are generated from the name fields **when a record is
  created** and never recalculate afterward. Fixing a name does not fix them.

## Confirmed account ids

| Thing | Id |
|---|---|
| Fund: General Fund | 2459 |
| Fund: Shades (campaign-specific) | 2454 |
| Campaign: Shades for All Access Playground | 844 |
| Campaign: Shade Structure Campaign (exists; past shade gifts do not use it) | 849 |
| Appeal: Website Donation | 3004 |
| Appeal: Shades | 2984 |
| Appeal: Peer Fundraising Pages | 2989 |
| Gift category: Donation | 6004 |
| Gift type: Gift / In Honor of / In Memory of | 1 / 10 / 11 |
| Payment type: Credit Card / Stripe | 1534 / 1549 |
| Payment type: Check / Cash / ACH-EFT | 1529 / 1524 / 1544 |
| Ack template: Shade Campaign Donation Ack (**letter**) | 544 |
| Ack template: Shade (**email**) | 554 |

Fund, campaign and the Shade ack templates are campaign-specific and change when
the shade campaign ends. General Fund and the Website Donation appeal are the
durable choices for a general donation.

## How gifts actually reach LGL

| Channel | Path |
|---|---|
| LGL Forms (MCF Widget on `/donate/`, Memorial / Honor) | LGL saves the gift itself, usually within a minute. "Require review before saving?" is unticked on both forms |
| Peer fundraiser Stripe links | `mcf-peer-fundraising` plugin webhook, automatic for one-time payments |
| Standalone Stripe link (QR code at the Commons) | `mcf-peer-fundraising` plugin webhook, automatic for one-time payments since October 2026. Recorded under General Fund and the Website Donation appeal |
| PayPal hosted button | **No sync, and no plugin alert. Enter these by hand.** The plugin supports PayPal, but it is not set up on the live site |

Checked 2027-01-01 against both forms' LGL Integration settings, the production
plugin's configuration and gift ledger, and December's gifts in LGL.

**Before entering any gift by hand:**

- Search LGL for it first, whatever the channel.
- If a Stripe link gift (peer or standalone) is missing from LGL, check **Peer
  Fundraising → LGL review** in WordPress. It may be waiting for a donor match or
  retrying every 15 minutes, and a hand entry would be duplicated when it syncs.
- The plugin does not send recurring Stripe link payments to LGL, and sends no
  "New donation" alert for them. Those do need entering by hand.

The Forms queue used to be the trap: a $500 donation sat there unnoticed for four
days in October, when forms needed a human to click Save and no submission
notification was switched on. If "Require review before saving?" is ever ticked
again, gifts will wait there. A form gift that is in Stripe but absent from LGL is
most likely in **Forms → Submission Queue**, not lost.

**The MCF Widget form's internal notification email is off on purpose** (Rob's
decision, 2026-12-31). Do not turn it back on for one-time gifts. The
`mcf-peer-fundraising` plugin already emails `fundraising@` a "New donation: …"
alert for each one. It waits up to an hour for LGL to create the gift, then goes
out on Stripe's next retry even without one, so an alert with no Little Green
Light link does not confirm the gift is in LGL. The plugin does not reliably alert
for recurring gifts, so if the form offers monthly giving again, turn the LGL
email back on with a conditional rule on each recipient: "Payment is recurring?"
doesn't equal "No". The form's donor confirmation email is a separate setting and
stays on. The Memorial / Honor form still sends its own notification as well as
the plugin's alert, so two emails there can be one gift.

Stripe payments carrying `form_name` metadata belong to LGL Forms. Any other
sync must skip them or the gift is recorded twice.

## The staff app

`https://moragacommunity.littlegreenlight.com` — not `app.littlegreenlight.com`,
which redirects to marketing. Useful paths:

- `/constituents/{id}` and `/constituents/{id}/contact_info`
- `/gifts/{id}`
- `/lgl_forms/queue/unsaved` — the submission queue
- `/constituents/search/group/{group_id}` — a group's members

LGL's UI uses native browser `confirm()` dialogs for deletes. Browser automation
cannot dismiss them and the page will appear to freeze; navigating away recovers
without performing the action.
