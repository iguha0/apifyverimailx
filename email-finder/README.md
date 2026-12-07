## Email Finder — name + company domain to a verified work email

Give this Actor a person's **first name**, **last name** and **company domain**, and it returns their **work email address** with a status and a confidence score. It works in bulk: paste a list, link a CSV, or chain it after any lead scraper.

**You pay only for emails found.** People with no email found, rows with a missing name or bad domain, and anything the run could not finish are returned in the output and **never charged**.

### Why this finder

- **Catch-all domains resolved.** Many B2B companies accept mail for any address, so most finders either guess or give up on them. This Actor's email comes from VeriMailX, which resolves the real mailbox on most B2B catch-all domains, so you get a definite answer instead of a guess.
- **Verified, not just pattern-matched.** Each email comes back with a status: `valid` (safe to send) or `risky` (accepted, lower confidence), plus a 0–100 confidence score.
- **Honest billing.** `valid` and `risky` finds are priced separately, so you never pay full price for a lower-confidence result.
- **Built for large lists.** Lookups run in parallel batches and results are saved as each batch finishes. If your run is about to hit its time limit, the Actor stops early, keeps everything found so far, and marks the rest as not looked up (not charged).

### Input

| Field | Description |
|---|---|
| `people` | List of people: `{"firstName": "Jane", "lastName": "Doe", "domain": "acme.com"}`. `fullName` works instead of first/last; `website` or a full URL works instead of `domain`. A plain string like `"Jane Doe, acme.com"` also works. |
| `firstName`, `lastName`, `domain` | A single lookup, handy for automations that call the Actor once per record. |
| `peopleFileUrl` | Public link to a CSV with columns like `first_name, last_name, domain` (or `full_name, website`). Google Sheets CSV export links work. Max 10 MB. |
| `datasetId` | Another Actor's dataset, e.g. a lead scraper's output. Records need a first name (or full name) and a domain or website. |

All sources are merged and duplicates removed. **Adding the last name noticeably improves results.**

```json
{
  "people": [
    { "firstName": "Jane", "lastName": "Doe", "domain": "acme.com" },
    { "fullName": "John Smith", "website": "https://www.globex.com" },
    "Ana Ruiz, initech.com"
  ]
}
```

### Output

One record per person:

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
| `valid` | Email found and the mailbox accepts mail. Safe to send. | Yes |
| `risky` | Email found and accepted, but with a lower-confidence signal. Send with care. | Yes, at the lower risky price |
| `not_found` | No address met the confidence bar. Adding a last name or correcting the domain often helps. | No |
| `invalid` / `unknown` | The candidate address does not accept mail, or no confident verdict was reached. | No |
| `invalid_input` | Missing first name or not a valid domain. | No |
| `error` | Not looked up in this run (e.g. the run's time limit was reached). | No |

Filter on `safeToSend` for a clean sending list.

### How long a run takes

Most lookups finish in seconds. Some domains take longer. **Recommended run timeout:** 5 minutes for a few hundred people, 15+ minutes for several thousand. If the time limit is reached, everything found so far is kept and charged, and the rest come back as `error` with the note *"Not looked up before this run's time limit"*, uncharged.

### Use it with the verifier

Already have emails? Use **[Email Verifier & Validator](https://apify.com/cold_email_master/bulk-email-verifier-validator)** — same B2B catch-all resolution, $0.70 per 1,000.

### Plans

Requires a paid Apify plan. Runs from free-plan accounts stop immediately and cost nothing.

### Support

Questions or a result that looks wrong? Open an issue on the Actor's **Issues** tab.

## Changelog

### 0.1.0
- First release: bulk and single lookups, CSV and dataset input, parallel batches, results saved as they finish, deadline-aware runs, separate pricing for valid and risky finds.
