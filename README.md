# HubSpot Duplicate Merger

Find and merge duplicate HubSpot records from a CSV export. Works for **contacts, companies, deals, tickets and custom objects**.

- Matching runs in your browser. Your CSV is never uploaded anywhere.
- You review every group and choose which record to keep.
- A backup CSV is required before the merge button unlocks.
- Merges go through a tiny relay (a Cloudflare Worker) that forwards them to HubSpot using **your own** private app token. The relay stores nothing.

## Why there is a relay

HubSpot's API refuses calls made directly from a web page, so a page hosted on GitHub Pages cannot merge records by itself. The Worker in `worker/` is a pass-through that the page is allowed to call. It adds the token, calls HubSpot, and returns the answer. It does not log or save tokens or contact data.

If you would rather not use the relay at all, skip it: the page can download a **merge list** (keep ID, merge ID) and you can run the merges your own way.

## How it fits together

| Part | Where it lives | Job |
| --- | --- | --- |
| Page (`index.html`, `app.js`, `dedupe-core.js`) | GitHub Pages | Upload CSV, find duplicates, review, trigger merges |
| Relay (`worker/`) | Cloudflare Workers (free plan is plenty) | Forward merge calls to HubSpot |
| Token | The user's own HubSpot private app | Typed into the page, kept in memory only |

## Setup

### 1. Deploy the relay

```bash
cd worker
# edit wrangler.toml: set ALLOWED_ORIGINS to https://YOUR-GITHUB-USERNAME.github.io
npx wrangler login
npx wrangler deploy
```

Wrangler prints the relay address, something like `https://hubspot-dedupe-relay.your-name.workers.dev`.

### 2. Publish the page

Push this repo to GitHub, then in the repo go to **Settings > Pages** and publish from the `main` branch, root folder. Your tool will be at `https://YOUR-GITHUB-USERNAME.github.io/REPO-NAME/`.

The `ALLOWED_ORIGINS` value must be the site address only (no repo name in it), for example `https://yourname.github.io`.

### 3. Create a HubSpot private app token (each user does this once, in their own account)

HubSpot: **Settings > Integrations > Private Apps > Create a private app**. Give it read and write permission for the object you want to clean:

- Contacts: `crm.objects.contacts.read`, `crm.objects.contacts.write`
- Companies: `crm.objects.companies.read`, `crm.objects.companies.write`
- Deals: `crm.objects.deals.read`, `crm.objects.deals.write`
- Tickets: `tickets`
- Custom objects: `crm.objects.custom.read`, `crm.objects.custom.write`

If HubSpot's own permission list uses different names for your account, follow HubSpot's list. The page's **Test connection** button tells you quickly whether the token works for the chosen object.

## Using it

There are two ways to get the list of duplicates. Pick one on the page.

**Option A: find duplicates for me** (works for any object)


1. In HubSpot, export the object as CSV. Include **Record ID**, **Create date** and the columns you want to match on (for contacts: email, additional email addresses, first and last name, company name, phone).
2. Open the page, pick the object, upload the CSV.
3. Check the suggested matching rules, then press **Find duplicates**.
4. Review each group. Choose the record to keep, untick anything that should not be merged.
5. Download the backup, paste the relay address and your token, test the connection, tick the confirmation box and merge.

**Option B: use HubSpot's own duplicate list** (from Manage Duplicates)

1. In HubSpot, open Manage Duplicates for the object and export the list. You get a .zip with one row per duplicate pair and a similarity percentage.
2. On the page, choose "Use HubSpot's own duplicate list" and upload the .zip as it is (no need to unzip).
3. Set the minimum similarity (80% is a sensible start), press **Show duplicates**.
4. Pairs that chain together (A with B, B with C) appear as one group, highest similarity first. Review, then back up and merge exactly as in option A.

The backup CSV in this mode contains every property HubSpot put in the export, so you can restore details if needed. Only the contacts export has been tested; companies should work the same way but check the first few groups carefully.


## Things worth knowing

- **Merges cannot be undone in HubSpot.** That is why the backup step is mandatory.
- **Deals and tickets** often look like duplicates when they are not (renewals, repeat requests). Review them carefully.
- **Large groups are skipped by default.** A big group usually means one shared value chained unrelated records together.
- **Results will not match HubSpot's built-in duplicate count exactly.** HubSpot uses its own fuzzy matching. Here you control the rules.
- **Custom objects:** enter the object type ID (like `2-1234567`) or its fully qualified name (like `p12345_pets`).
- The relay uses HubSpot's `/crm/v3/objects/{objectType}/merge` endpoint. HubSpot also has a newer date-versioned path; if v3 is ever retired, change `OBJECTS_BASE` at the top of `worker/src/index.js`.
- Pace: the page merges about four records per second and waits out HubSpot rate limits automatically.

## Run the tests

```bash
npm test
```

Covers CSV parsing, the matching rules, grouping, and keeper selection.

## Run it locally

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000. The default `wrangler.toml` already allows that address for testing; remove it before a public deploy if you prefer.
