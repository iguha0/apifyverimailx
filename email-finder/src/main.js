import { Actor, log as apifyLog } from 'apify';

// VeriMailX Email Finder — Apify Actor.
//
// Input: people as first name, optional last name and company domain (pasted,
// from a CSV/TXT link, or from another Actor's dataset). Output: one record per
// person with the work email VeriMailX found, its status and confidence.
//
// Charging: only rows where an email was returned are charged. A valid email
// fires EVENT_FOUND; a risky one (accepted, lower confidence) fires
// EVENT_FOUND_RISKY, which is priced lower. Not found, invalid input and
// anything the run could not finish are never charged.

const log = apifyLog;

const API_KEY_ENV = 'APIFY-VERIMAILX-API-KEY';
const API_BASE = process.env.VERIMAILX_FINDER_BASE_URL || 'https://www.verimailx.com';
const BATCH_ENDPOINT = `${API_BASE}/api/public/v1/find-email/batch`;

const EVENT_FOUND = 'email-found';
const EVENT_FOUND_RISKY = 'email-found-risky';

// The batch endpoint takes up to 100 people per job. Smaller jobs keep one slow
// domain from holding back the rest; all jobs are submitted up front so they run
// side by side on the service.
const MAX_BATCH = 100;
const MIN_BATCH = 10;
const TARGET_JOBS = 80;

const SUBMIT_TIMEOUT_MS = 60_000;
const POLL_TIMEOUT_MS = 60_000;
const SUBMIT_ATTEMPTS = 4;
const POLL_INTERVAL_MS = 2_000; // minimum gap between checks of the same job
const POLL_SPACING_MS = 250; // gap between consecutive status requests overall
const NOT_FOUND_GRACE_MS = 5 * 60 * 1000;
const MAX_NOT_FOUND_AFTER_SEEN = 15;
const MAX_RUN_COLLECT_MS = 6 * 60 * 60 * 1000;
const DEADLINE_SAFETY_MS = 20_000;
const PUSH_BATCH_SIZE = 500;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

const FOUND_STATUSES = new Set(['valid', 'risky']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Plan gate. Apify pays the developer only for runs by users on a paid plan,
// while every lookup still costs VeriMailX capacity. A hard block turned away
// every Store visitor trying the Actor on Apify's free credit, so nobody ever
// became a user and the Actor never ranked. Free-plan callers now get a small
// trial per run (FREE_TRIAL_PEOPLE, default 10) and a clear note about the
// cap; paid-plan callers are unlimited. Fails closed on the cap: on the
// platform only an explicit "1" counts as paying.
// ---------------------------------------------------------------------------
const FREE_TRIAL_PEOPLE = Math.max(0, Number(process.env.FREE_TRIAL_PEOPLE ?? 10) || 0);

function isFreePlanCaller() {
    if (process.env.ALLOW_FREE_PLAN === '1') return false;
    if (process.env.APIFY_IS_AT_HOME !== '1') return false;
    return process.env.APIFY_USER_IS_PAYING !== '1';
}

// ---------------------------------------------------------------------------
// Input normalisation
// ---------------------------------------------------------------------------
const clean = (v) => (typeof v === 'string' ? v.trim() : (v == null ? '' : String(v).trim()));

// "https://www.Acme.com/about" -> "acme.com". The service normalises too, but
// doing it here makes de-duplication and the output consistent.
function normaliseDomain(value) {
    let d = clean(value).toLowerCase();
    if (!d) return '';
    if (d.includes('@')) d = d.split('@').pop();
    d = d.replace(/^[a-z]+:\/\//, '').replace(/^www\./, '');
    d = d.split(/[/?#:\s]/)[0];
    return d.replace(/\.+$/, '');
}

const DOMAIN_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;

// Accept the many spellings people use for the same columns.
const keyOf = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
const FIRST_KEYS = ['firstname', 'first', 'givenname', 'fname'];
const LAST_KEYS = ['lastname', 'last', 'surname', 'familyname', 'lname'];
const FULL_KEYS = ['fullname', 'name', 'personname', 'contactname'];
const DOMAIN_KEYS = ['domain', 'companydomain', 'website', 'companywebsite', 'url', 'companyurl', 'emaildomain', 'site'];
const LINKEDIN_KEYS = ['linkedinurl', 'linkedin', 'linkedinprofile', 'linkedinprofileurl', 'profileurl', 'personlinkedinurl'];

const isLinkedIn = (v) => /(^|\.)linkedin\.com/i.test(clean(v).replace(/^[a-z]+:\/\//i, '').split('/')[0]);

// "https://www.linkedin.com/in/jane-doe-4b1a2c3/" -> { first: "Jane", last: "Doe" }.
// Public slugs are usually first-last plus an optional id suffix; anything
// that does not look like that yields nothing rather than a guess.
function nameFromLinkedIn(url) {
    const m = clean(url).match(/linkedin\.com\/in\/([^/?#]+)/i);
    if (!m) return null;
    let slug;
    try { slug = decodeURIComponent(m[1]); } catch { slug = m[1]; }
    const parts = slug.toLowerCase().split('-').filter(Boolean);
    while (parts.length > 2 && /\d/.test(parts[parts.length - 1])) parts.pop();
    const words = parts.filter((w) => /^[\p{L}'.]+$/u.test(w));
    if (words.length < 2) return null;
    const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1);
    return { first: cap(words[0]), last: words.slice(1).map(cap).join(' ') };
}

function pickKey(obj, keys) {
    for (const [k, v] of Object.entries(obj ?? {})) {
        if (keys.includes(keyOf(k)) && clean(v)) return clean(v);
    }
    return '';
}

// Turn one loose record into { firstName, lastName, domain }. A full name is
// split on the first space when separate first/last fields are absent.
function toPerson(raw) {
    if (raw == null) return null;
    if (typeof raw === 'string') {
        // "Jane Doe, acme.com" or "Jane Doe acme.com"
        const m = raw.trim().match(/^(.*?)[,;\t ]+([^\s,;]+\.[a-z]{2,}\S*)$/i);
        if (!m) return { firstName: '', lastName: '', domain: '', source: raw };
        raw = { fullName: m[1], domain: m[2] };
    }
    let firstName = pickKey(raw, FIRST_KEYS);
    let lastName = pickKey(raw, LAST_KEYS);
    const linkedinUrl = pickKey(raw, LINKEDIN_KEYS)
        || Object.values(raw).map(clean).find((v) => /linkedin\.com\/in\//i.test(v)) || '';
    if (!firstName) {
        const full = pickKey(raw, FULL_KEYS);
        if (full) {
            const parts = full.split(/\s+/);
            firstName = parts.shift() ?? '';
            if (!lastName) lastName = parts.join(' ');
        }
    }
    if (!firstName && linkedinUrl) {
        const n = nameFromLinkedIn(linkedinUrl);
        if (n) { firstName = n.first; if (!lastName) lastName = n.last; }
    }
    // Never take a LinkedIn link as the company website.
    let domainRaw = '';
    for (const [k, v] of Object.entries(raw ?? {})) {
        if (DOMAIN_KEYS.includes(keyOf(k)) && clean(v) && !isLinkedIn(v)) { domainRaw = clean(v); break; }
    }
    const domain = normaliseDomain(domainRaw);
    return linkedinUrl ? { firstName, lastName, domain, linkedinUrl } : { firstName, lastName, domain };
}

function validatePerson(p) {
    if (!p?.firstName) return p?.linkedinUrl ? 'Could not read a name from the LinkedIn URL; add firstName/lastName.' : 'First name is missing.';
    if (!p.domain) {
        return p.linkedinUrl
            ? 'A LinkedIn URL needs the company domain or website too (e.g. "domain": "acme.com"): the email is looked up at that company.'
            : 'Company domain is missing. Add the domain or website of the company the person works at (e.g. acme.com).';
    }
    if (!DOMAIN_RE.test(p.domain)) return `"${p.domain}" is not a valid company domain.`;
    return null;
}

const personKey = (p) => `${p.firstName}|${p.lastName}|${p.domain}`.toLowerCase();

// Minimal RFC 4180 CSV reader.
function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = '';
    let q = false;
    for (let i = 0; i < text.length; i += 1) {
        const c = text[i];
        if (q) {
            if (c === '"') { if (text[i + 1] === '"') { field += '"'; i += 1; } else q = false; } else field += c;
            continue;
        }
        if (c === '"') { q = true; continue; }
        if (c === ',' || c === ';' || c === '\t') { row.push(field); field = ''; continue; }
        if (c === '\r') continue;
        if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
        field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

async function readPeopleFromUrl(url) {
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok) throw new Error(`Could not download ${url}: ${response.status} ${response.statusText}.`);
    const text = await response.text();
    if (text.length > MAX_FILE_BYTES) throw new Error(`The file at ${url} is over ${MAX_FILE_BYTES / 1024 / 1024} MB. Split it into smaller files.`);
    const rows = parseCsv(text);
    if (rows.length === 0) return [];
    const header = rows[0].map((h) => keyOf(h));
    const known = [...FIRST_KEYS, ...LAST_KEYS, ...FULL_KEYS, ...DOMAIN_KEYS, ...LINKEDIN_KEYS];
    if (header.some((h) => known.includes(h))) {
        return rows.slice(1).map((r) => Object.fromEntries(rows[0].map((h, i) => [h, r[i] ?? ''])));
    }
    // No header: treat each line as free text "Name, domain".
    return rows.map((r) => r.join(' '));
}

async function readPeopleFromDataset(datasetId) {
    const dataset = await Actor.openDataset(datasetId, { forceCloud: true });
    const out = [];
    let offset = 0;
    for (;;) {
        const { items } = await dataset.getData({ offset, limit: 1000 });
        out.push(...items);
        if (items.length < 1000) break;
        offset += items.length;
    }
    return out;
}

async function collectPeople(input) {
    const raw = [];
    if (input?.firstName || input?.domain || input?.fullName) {
        raw.push({ firstName: input.firstName, lastName: input.lastName, fullName: input.fullName, domain: input.domain });
    }
    if (Array.isArray(input?.people)) for (const p of input.people) raw.push(p);
    if (clean(input?.peopleFileUrl)) {
        const fromFile = await readPeopleFromUrl(clean(input.peopleFileUrl));
        log.info(`Read ${fromFile.length} row(s) from ${clean(input.peopleFileUrl)}`);
        for (const p of fromFile) raw.push(p);
    }
    if (clean(input?.datasetId)) {
        const fromDataset = await readPeopleFromDataset(clean(input.datasetId));
        log.info(`Read ${fromDataset.length} record(s) from dataset ${clean(input.datasetId)}`);
        for (const p of fromDataset) raw.push(p);
    }
    return raw;
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
async function request(url, options, timeoutMs, what) {
    try {
        return await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
            throw new Error(`${what} did not answer within ${Math.round(timeoutMs / 1000)}s.`);
        }
        throw err;
    }
}

class ApiError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

async function submitBatch(people, apiKey) {
    const items = people.map((p) => (p.lastName
        ? { firstName: p.firstName, lastName: p.lastName, domain: p.domain }
        : { firstName: p.firstName, domain: p.domain }));
    const response = await request(BATCH_ENDPOINT, {
        method: 'POST',
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
    }, SUBMIT_TIMEOUT_MS, 'VeriMailX');
    const text = await response.text().catch(() => '');
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }

    if (response.status === 401) throw new ApiError(401, 'VeriMailX rejected the API key. Check APIFY-VERIMAILX-API-KEY on this Actor.');
    if (response.status === 402) throw new ApiError(402, `Not enough VeriMailX credits. ${body?.message ?? ''}`.trim());
    if (response.status === 429) throw new ApiError(429, 'VeriMailX rate limit reached.');
    if (!response.ok) throw new ApiError(response.status, `VeriMailX returned ${response.status}: ${(body?.message ?? text).slice(0, 200)}`);
    if (!body?.jobId && !body?.job_id) throw new ApiError(0, `VeriMailX accepted the batch but returned no job id: ${text.slice(0, 200)}`);
    return body;
}

// One status check. Returns 'open' | 'completed' | 'failed'.
async function checkJob(job, apiKey, onRows) {
    let payload;
    try {
        const response = await request(job.statusUrl, { headers: { 'X-API-Key': apiKey } }, POLL_TIMEOUT_MS, 'VeriMailX status');
        const text = await response.text().catch(() => '');
        if (response.status === 404) {
            job.notFound += 1;
            const waited = Date.now() - job.submittedAt;
            if (job.everSeen ? job.notFound >= MAX_NOT_FOUND_AFTER_SEEN : waited > NOT_FOUND_GRACE_MS) {
                job.error = `The status endpoint does not recognise job ${job.id} after ${Math.round(waited / 1000)}s.`;
                return 'failed';
            }
            return 'open';
        }
        if (!response.ok) return 'open';
        job.notFound = 0;
        job.everSeen = true;
        payload = JSON.parse(text);
    } catch {
        return 'open';
    }

    if (Array.isArray(payload?.results) && payload.results.length > 0) await onRows(job, payload.results);
    if (payload?.status === 'completed') return 'completed';
    if (payload?.status === 'failed') {
        job.error = `VeriMailX reported job ${job.id} failed: ${payload.error ?? payload.message ?? 'no reason given'}.`;
        return 'failed';
    }
    return 'open';
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------
function resultRecord(person, row) {
    const status = clean(row?.status).toLowerCase() || 'unknown';
    const email = clean(row?.email).toLowerCase() || null;
    const found = Boolean(email) && FOUND_STATUSES.has(status);
    const confidence = Number.isFinite(Number(row?.confidence)) && row?.confidence !== null ? Number(row.confidence) : null;
    return {
        firstName: person.firstName,
        lastName: person.lastName || null,
        domain: person.domain,
        ...(person.linkedinUrl ? { linkedinUrl: person.linkedinUrl } : {}),
        email,
        status,
        found,
        safeToSend: found && status === 'valid',
        confidence,
        reason: row?.reason ?? null,
        charged: false,
        checkedAt: new Date().toISOString(),
    };
}

function errorRecord(person, message, status = 'error') {
    return {
        firstName: person.firstName || null,
        lastName: person.lastName || null,
        domain: person.domain || null,
        ...(person.linkedinUrl ? { linkedinUrl: person.linkedinUrl } : {}),
        email: null,
        status,
        found: false,
        safeToSend: false,
        confidence: null,
        reason: message,
        charged: false,
        checkedAt: new Date().toISOString(),
    };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
    await Actor.init();

    log.info(`plan-flag=${process.env.APIFY_USER_IS_PAYING ?? 'absent'} onPlatform=${process.env.APIFY_IS_AT_HOME === '1'}`);
    const freePlan = isFreePlanCaller();
    if (freePlan && FREE_TRIAL_PEOPLE === 0) {
        log.warning('This Actor is available to users on a paid Apify plan. Nothing was looked up and nothing was charged.');
        await Actor.exit('Requires a paid Apify plan. On a paid plan and seeing this? Report it through the Actor Issues tab.');
        return;
    }

    const apiKey = process.env[API_KEY_ENV];
    if (!apiKey) {
        await Actor.fail(`${API_KEY_ENV} is not set on this Actor, so no lookups can run.`);
        return;
    }

    const input = (await Actor.getInput()) ?? {};
    let raw;
    try {
        raw = await collectPeople(input);
    } catch (err) {
        await Actor.fail(err.message);
        return;
    }

    // Normalise, validate, de-duplicate.
    const invalid = [];
    const people = [];
    const keys = new Set();
    let duplicates = 0;
    for (const r of raw) {
        const p = toPerson(r);
        const problem = validatePerson(p);
        if (problem) { invalid.push(errorRecord(p ?? {}, problem, 'invalid_input')); continue; }
        const k = personKey(p);
        if (keys.has(k)) { duplicates += 1; continue; }
        keys.add(k);
        people.push(p);
    }
    if (duplicates) log.info(`Skipped ${duplicates} duplicate person/domain pair(s).`);

    // Free-plan trial cap: look up the first FREE_TRIAL_PEOPLE people, return
    // the rest as uncharged rows that say why, so nothing silently disappears.
    let trialSkipped = 0;
    if (freePlan && people.length > FREE_TRIAL_PEOPLE) {
        const rest = people.splice(FREE_TRIAL_PEOPLE);
        trialSkipped = rest.length;
        for (const p of rest) {
            invalid.push(errorRecord(p, `Free Apify plan: up to ${FREE_TRIAL_PEOPLE} people per run. Upgrade to any paid Apify plan for unlimited lookups.`, 'free_plan_limit'));
        }
        log.warning(`Free Apify plan: looking up the first ${FREE_TRIAL_PEOPLE} of ${FREE_TRIAL_PEOPLE + trialSkipped} people. The rest are in the output, not charged.`);
    }
    if (invalid.length) log.warning(`${invalid.length} row(s) skipped: missing first name or a valid domain. They are in the output, not charged.`);

    let saved = 0;
    let charged = 0;
    let found = 0;
    let limitReached = false;

    // Saves records; found ones are charged by event. Serialised so counts stay exact.
    let chain = Promise.resolve();
    const save = (records) => {
        chain = chain.then(async () => {
            if (limitReached || records.length === 0) return;
            const byEvent = new Map();
            for (const r of records) {
                const ev = r.found ? (r.status === 'valid' ? EVENT_FOUND : EVENT_FOUND_RISKY) : null;
                const list = byEvent.get(ev) ?? [];
                list.push(r);
                byEvent.set(ev, list);
            }
            for (const [ev, list] of byEvent) {
                for (let i = 0; i < list.length && !limitReached; i += PUSH_BATCH_SIZE) {
                    const batch = list.slice(i, i + PUSH_BATCH_SIZE);
                    try {
                        if (ev) for (const r of batch) r.charged = true;
                        const result = ev ? await Actor.pushData(batch, ev) : await Actor.pushData(batch);
                        if (ev && result?.eventChargeLimitReached) {
                            const n = result.chargedCount ?? 0;
                            saved += n;
                            charged += n;
                            found += n;
                            limitReached = true;
                            log.warning(`Reached the maximum cost you set for this run after ${saved} result(s); stopping.`);
                        } else {
                            saved += batch.length;
                            if (ev) { charged += batch.length; found += batch.length; }
                        }
                    } catch (err) {
                        log.error(`Could not save ${batch.length} result(s): ${err?.message ?? err}`);
                    }
                }
            }
        });
        return chain;
    };

    await save(invalid);

    // Nothing usable is an input problem, not a crash: every row is already in
    // the dataset (uncharged) with the reason, so finish cleanly with a message
    // that says what to add. Failing the run here only hurt the Actor's quality
    // score and showed users a red FAILED for a fixable input.
    if (people.length === 0) {
        await chain;
        const missingDomain = invalid.some((r) => /domain/i.test(String(r.reason ?? '')));
        const message = raw.length === 0
            ? 'No people in the input. Add a first name (or full name, or LinkedIn URL) and the company domain for each person.'
            : missingDomain
                ? 'Nothing looked up and nothing charged: each person needs the company domain or website (e.g. acme.com), including rows given as a LinkedIn URL. See the reason column in the results.'
                : 'Nothing looked up and nothing charged: each person needs a first name (or full name, or LinkedIn URL) and a company domain. See the reason column in the results.';
        log.warning(message);
        await Actor.exit(message);
        return;
    }

    // Deadline: stop shortly before the run's own time limit (which a caller
    // may have set short) so finished results are kept and paid for.
    const timeoutAt = Actor.getEnv()?.timeoutAt ?? process.env.ACTOR_TIMEOUT_AT ?? process.env.APIFY_TIMEOUT_AT ?? null;
    const stopAt = timeoutAt ? new Date(timeoutAt).getTime() - DEADLINE_SAFETY_MS : Infinity;
    const startedAt = Date.now();
    const pastDeadline = () => Date.now() >= stopAt || Date.now() - startedAt > MAX_RUN_COLLECT_MS;

    const size = Math.min(MAX_BATCH, Math.max(MIN_BATCH, Math.ceil(people.length / TARGET_JOBS)));
    const chunks = [];
    for (let i = 0; i < people.length; i += size) chunks.push(people.slice(i, i + size));
    log.info(`Looking up ${people.length} person(s) in ${chunks.length} batch(es) of up to ${size}.`);

    const done = new Set(); // personKey of people with a final row
    const onRows = async (job, rows) => {
        const records = [];
        for (const row of rows) {
            const idx = Number(row?.itemIndex);
            const person = Number.isInteger(idx) ? job.people[idx] : null;
            if (!person) continue;
            const k = personKey(person);
            if (done.has(k)) continue;
            const status = clean(row?.status).toLowerCase();
            if (row?.accepted === false) {
                done.add(k);
                records.push(errorRecord(person, row?.reason ?? row?.message ?? 'Rejected by VeriMailX before processing.', 'invalid_input'));
                continue;
            }
            if (!status || status === 'processing' || status === 'pending' || status === 'queued') continue;
            done.add(k);
            records.push(resultRecord(person, row));
        }
        await save(records);
    };

    // Submit every batch up front so they all run at once.
    const jobs = [];
    const failures = [];
    let noCredits = null;
    for (let i = 0; i < chunks.length && !pastDeadline() && !limitReached; i += 1) {
        let body;
        for (let attempt = 1; ; attempt += 1) {
            try {
                body = await submitBatch(chunks[i], apiKey);
                break;
            } catch (err) {
                const retry = err.status === 429 || err.status >= 500 || /did not answer/.test(err.message);
                if (retry && attempt < SUBMIT_ATTEMPTS && !pastDeadline()) {
                    await sleep(2000 * attempt);
                    continue;
                }
                if (err.status === 402) noCredits = err.message;
                else if (err.status === 401) { await chain; await Actor.fail(err.message); return; } else failures.push(err.message);
                log.error(`Batch ${i + 1}/${chunks.length}: ${err.message}`);
                break;
            }
        }
        if (noCredits) break;
        if (!body) continue;
        const id = body.jobId ?? body.job_id;
        if (body.rejected) log.warning(`Batch ${i + 1}: ${body.rejected} row(s) rejected by VeriMailX validation (not charged).`);
        jobs.push({
            id,
            people: chunks[i],
            statusUrl: `${BATCH_ENDPOINT}?job_id=${encodeURIComponent(id)}`,
            submittedAt: Date.now(),
            lastCheck: 0,
            notFound: 0,
            everSeen: false,
        });
    }
    if (jobs.length) log.info(`${jobs.length} batch(es) running; saving results as each one finishes.`);

    // Round-robin status checks over open jobs.
    let open = jobs.slice();
    const check = async (job) => {
        job.lastCheck = Date.now();
        const state = await checkJob(job, apiKey, onRows).catch((err) => { job.error = err?.message ?? String(err); return 'failed'; });
        if (state === 'open') return;
        open = open.filter((j) => j !== job);
        if (state === 'failed') { failures.push(job.error); log.error(job.error); }
    };
    while (open.length > 0 && !limitReached) {
        if (pastDeadline()) {
            for (const job of open.slice()) await check(job);
            break;
        }
        const job = open.reduce((a, b) => (a.lastCheck <= b.lastCheck ? a : b));
        const due = job.lastCheck + POLL_INTERVAL_MS - Date.now();
        if (due > 0) await sleep(Math.min(due, Math.max(0, stopAt - Date.now())));
        if (pastDeadline()) continue;
        await check(job);
        await sleep(POLL_SPACING_MS);
    }
    await chain;

    // People with no final row.
    const unfinished = limitReached ? [] : people.filter((p) => !done.has(personKey(p)));
    let reason = null;
    if (unfinished.length) {
        if (open.length) reason = 'Not looked up before this run\'s time limit. Raise the run timeout and run these again.';
        else if (noCredits) reason = noCredits;
        else reason = failures[0] ?? 'VeriMailX returned no result for this person.';
        await save(unfinished.map((p) => errorRecord(p, reason)));
        await chain;
        log.warning(`${unfinished.length} person(s) without a result, not charged: ${reason}`);
    }

    log.info(`Done. people=${people.length} found=${found} charged=${charged} saved=${saved}.`);

    const answered = people.length - unfinished.length;
    if (answered === 0 && !open.length) {
        await Actor.fail(reason ?? 'No results could be saved.');
        return;
    }
    let summary = `Found ${found} email(s) for ${people.length} person(s).`;
    if (trialSkipped) summary += ` Free plan: ${trialSkipped} more not looked up (limit ${FREE_TRIAL_PEOPLE} per run; any paid Apify plan removes it).`;
    summary += ' Next: verify existing lists with cold_email_master/bulk-email-verifier-validator.';
    if (unfinished.length) {
        await Actor.exit(`${summary} ${unfinished.length} not looked up and not charged. ${reason}`);
        return;
    }
    await Actor.exit(summary);
}

main().catch(async (err) => {
    log.error(`Fatal: ${err?.stack ?? err}`);
    try { await Actor.exit(1); } catch { /* noop */ }
    process.exit(1);
});
