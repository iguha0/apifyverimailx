## Email Finder: find anyone's work email from a name or LinkedIn URL plus company domain

**Email Finder** finds a person's **work email address** from their **first name, last name and company domain**, or from their **LinkedIn profile URL** plus the company domain. Every email is verified before you get it: you receive a `valid` or `risky` status, a 0–100 confidence score and a `safeToSend` flag, so you can send straight from the results without a separate verification step.

Use it as a **bulk email finder** for thousands of leads from a CSV, Google Sheet or another Actor's dataset, or as an **email lookup API** that finds one email per call from Clay, Make, Zapier, n8n or your own code.

**$4 per 1,000 emails found. You pay only for emails found.** Not found, invalid input and anything the run did not finish cost nothing. No subscription, no monthly credits that expire.

### What does Email Finder do?

- 🔎 **Finds work emails by name and company domain.** `Jane Doe` + `acme.com` → `jane.doe@acme.com`.
- 🔗 **Finds emails from LinkedIn profile URLs.** `linkedin.com/in/jane-doe-4b1a2c3` + `acme.com` → `jane.doe@acme.com`.
- ✅ **Verifies every email it returns.** Each result is checked against the mail server, so you never pay for a pattern guess that bounces.
- 🎯 **Resolves B2B catch-all domains.** Many companies accept mail for *any* address, which makes ordinary email finders guess. This finder uses [VeriMailX](https://verimailx.com) mailbox resolution to give a definite answer on most catch-all domains.
- 📦 **Works in bulk.** Paste a list, link a CSV or Google Sheet, or chain it after any lead scraper. Lookups run in parallel batches and results are saved as they arrive.
- 💸 **Charges only for results.** `valid` finds and lower-confidence `risky` finds are priced separately.

### Why use this email finder instead of Hunter, Apollo or Snov?

| | **This Email Finder** | Typical subscription email finder |
|---|---|---|
| Price per 1,000 emails found | **$4** (valid), $2 (risky) | Hunter: $49/month for 2,000 credits on Starter ≈ $24.50 per 1,000 |
| Subscription | **None**, pay per email found | Monthly or yearly plan |
| Unused credits | **Nothing to expire** | Reset every month |
| Catch-all domains | **Resolved to a real mailbox** on most B2B domains | Usually marked "accept-all" or guessed |
| Bulk and automation | CSV, Google Sheets, datasets, API, Clay, Make, Zapier, n8n | Varies by plan |

Hunter.io price from its public pricing page (Starter, monthly billing).

### How to find someone's email address

1. Click **Try for free** (works on the free Apify plan, up to 10 people per run).
2. Add people in **People**: a first name, last name and company domain for each. Or paste LinkedIn profile URLs with the company domain.
3. For a big list, put a CSV link in **Link to a CSV file**. A Google Sheets *File → Share → Publish to web → CSV* link works.
4. Click **Start**. Most emails come back within seconds.
5. Download the results as **CSV, Excel or JSON**, or filter on `safeToSend = true` for a send-ready list.

### Input

| Field | What to put in it |
|---|---|
| `people` | A list of people. Each item: `{"firstName": "Jane", "lastName": "Doe", "domain": "acme.com"}`. `fullName` works instead of first/last, a LinkedIn profile URL (`linkedinUrl`) works instead of the name, and `website` or a full URL works instead of `domain`. |
| `firstName`, `lastName`, `domain` | One lookup per run. Handy for automations that call the Actor once per record. |
| `peopleFileUrl` | Public link to a CSV with columns such as `first_name, last_name, domain` (or `full_name, linkedin_url, website`). Google Sheets CSV links work. Max 10 MB. |
| `datasetId` | The dataset of another Actor, e.g. a LinkedIn or Google Maps lead scraper. Records need a first name, full name or LinkedIn URL, plus a domain or website. |

All sources are merged and duplicates removed. **Adding the last name noticeably improves the hit rate.**

```json
{
  "people": [
    { "firstName": "Jane", "lastName": "Doe", "domain": "acme.com" },
    { "fullName": "John Smith", "website": "https://www.globex.com" },
    { "linkedinUrl": "https://www.linkedin.com/in/jane-roe-4b1a2c3", "domain": "initech.com" }
  ]
}
```

### Output: verified work emails with a confidence score

One record per person, downloadable as CSV, Excel, JSON or via API:

```json
{
  "firstName": "Jane",
  "lastName": "Doe",
  "domain": "acme.com",
  "email": "jane.doe@acme.com",
  "status": "valid",
  "found": true,
  "safeToSend": true,
  "confidence": 93,
  "reason": "Mailbox accepted",
  "charged": true,
  "checkedAt": "2026-12-08T10:00:00.000Z"
}
```

| `status` | Meaning | Charged |
|---|---|---|
| `valid` | Email found and the mailbox accepts mail. Safe to send. | Yes, $4 per 1,000 |
| `risky` | Email found and accepted, but with a lower-confidence signal. Send with care. | Yes, $2 per 1,000 |
| `not_found` | No address met the confidence bar. Adding a last name or fixing the domain often helps. | No |
| `invalid` / `unknown` | The candidate address does not accept mail, or no confident verdict was reached. | No |
| `invalid_input` | Missing name or not a valid domain. | No |
| `free_plan_limit` | Over the 10-person free-plan limit for this run. | No |
| `error` | Not looked up in this run (e.g. the run's time limit was reached). | No |

### How much does it cost to find an email?

| Emails found | Cost |
|---|---|
| 100 valid | $0.40 |
| 1,000 valid | $4.00 |
| 10,000 valid | $40.00 |
| 10,000 people searched, 6,000 found (valid) | $24.00 (the 4,000 not found are free) |

Plus a $0.001 start fee per run. Set **Max cost per run** in the run options to cap spending; the run stops cleanly at your limit and keeps everything found.

### Find emails from LinkedIn profiles

Give a LinkedIn profile URL and the company's domain. The name is read from the URL (`linkedin.com/in/jane-doe-4b1a2c3` → Jane Doe), then the finder looks up and verifies the email. If a URL has no readable name (e.g. `linkedin.com/in/jdoe`), add `firstName`/`lastName` to that row; it is returned uncharged with a note otherwise.

Tip: run a LinkedIn or company scraper first, then pass its dataset ID in `datasetId`. Any field named `linkedinUrl`, `linkedin`, `profileUrl` or a value containing `linkedin.com/in/` is picked up automatically.

### Email Finder API: use it from code, Clay, Make, Zapier or n8n

Find one email synchronously and get the result in the HTTP response:

```bash
curl -X POST "https://api.apify.com/v2/acts/cold_email_master~email-finder/run-sync-get-dataset-items?token=YOUR_APIFY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"firstName": "Jane", "lastName": "Doe", "domain": "acme.com"}'
```

**JavaScript**

```js
import { ApifyClient } from 'apify-client';

const client = new ApifyClient({ token: 'YOUR_APIFY_TOKEN' });
const run = await client.actor('cold_email_master/email-finder').call({
    people: [{ firstName: 'Jane', lastName: 'Doe', domain: 'acme.com' }],
});
const { items } = await client.dataset(run.defaultDatasetId).listItems();
console.log(items.filter((i) => i.safeToSend));
```

**Python**

```python
from apify_client import ApifyClient

client = ApifyClient("YOUR_APIFY_TOKEN")
run = client.actor("cold_email_master/email-finder").call(run_input={
    "people": [{"firstName": "Jane", "lastName": "Doe", "domain": "acme.com"}],
})
emails = [i for i in client.dataset(run["defaultDatasetId"]).iterate_items() if i["safeToSend"]]
```

**No-code:** use the Apify integration in [Make](https://apify.com/integrations/make), [Zapier](https://apify.com/integrations/zapier) or [n8n](https://apify.com/integrations/n8n), or an HTTP request in Clay with the `run-sync-get-dataset-items` URL above. Map `firstName`, `lastName` and `domain` from your table and read back `email`, `status` and `confidence`.

### How long does a run take?

Most lookups finish in seconds. Some domains take longer. **Recommended run timeout:** 5 minutes for a few hundred people, 15+ minutes for several thousand. If the time limit is reached, everything found so far is kept and charged, and the rest come back as `error` with the note *"Not looked up before this run's time limit"*, uncharged.

### FAQ

**How do I find someone's work email address?**
You need their name (or LinkedIn URL) and the domain of the company they work at. Enter both, run the Actor, and you get the verified address with a status and confidence score.

**How accurate is this email finder?**
Every email returned has been checked against the company's mail server. `valid` means the mailbox accepts mail; `risky` means it was accepted with a weaker signal. Filter on `safeToSend` for the safest list. The confidence score (0–100) lets you set your own threshold.

**What is a catch-all domain, and can this find emails on one?**
A catch-all (accept-all) domain accepts mail for any address, so a normal SMTP check cannot tell real mailboxes from fake ones. Most email finders return "accept-all" or a guessed pattern there. This finder resolves the real mailbox on most B2B catch-all domains and returns a definite `valid` or `risky` result, marked `catch_all_verified` in `reason`.

**Can I find an email from a LinkedIn profile?**
Yes. Pass the LinkedIn profile URL and the company domain. See [Find emails from LinkedIn profiles](#find-emails-from-linkedin-profiles).

**Can I find emails without the company domain?**
Not yet. The domain is required. If you only have a company name, run a company or Google Maps scraper first to get the website, then chain this Actor with `datasetId`.

**Do I pay if no email is found?**
No. Only `valid` and `risky` finds are charged. Not found, invalid input, free-plan overflow and anything left unfinished are free.

**Is there a free email finder plan?**
Yes. On the free Apify plan each run finds emails for up to 10 people. Any paid Apify plan removes the limit.

**Is this a Hunter.io or Apollo alternative?**
Yes, for the "find an email by name and domain" job. There is no subscription and no expiring credits, you pay $4 per 1,000 emails found, and catch-all domains are resolved instead of guessed.

**Is it legal to find business emails?**
This Actor returns professional (work) email addresses for business outreach. Contacting people is governed by laws such as GDPR, CAN-SPAM and CASL: have a legitimate interest, identify yourself, and honour opt-outs. If unsure, ask a lawyer.

### Other tools from the same developer

- **[Email Verifier & Validator](https://apify.com/cold_email_master/bulk-email-verifier-validator)**: already have emails? Clean your list before sending. The same B2B catch-all resolution, $0.70 per 1,000.
- **[Email Verifier MCP Server](https://apify.com/cold_email_master/email-verifier-mcp-server)**: let Claude, ChatGPT or Cursor verify emails mid-conversation.

### Support

Questions, a feature request or a result that looks wrong? Open an issue on the **Issues** tab.

## Changelog

### 0.2.0
- Free Apify plan accounts can now try the Actor: up to 10 people per run.
- LinkedIn profile URLs accepted in place of the name (`linkedinUrl`, CSV column or dataset field).

### 0.1.0
- First release: bulk and single lookups, CSV and dataset input, parallel batches, results saved as they finish, deadline-aware runs, separate pricing for valid and risky finds.
