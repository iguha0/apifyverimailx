import { Actor } from 'apify';

// Logger that uses Actor.log when running on Apify, console locally.
const log = {
    info: (msg) => (Actor.log ? Actor.log.info(msg) : console.log(`INFO  ${msg}`)),
    warning: (msg) => (Actor.log ? Actor.log.warning(msg) : console.warn(`WARN  ${msg}`)),
    error: (msg) => (Actor.log ? Actor.log.error(msg) : console.error(`ERROR ${msg}`)),
};

// Environment variable holding the Verimailx API key.
// Set it in the Apify console under "Environment variables" / Secrets.
const API_KEY_ENV = 'APIFY-VERIMAILX-API-KEY';
// Overridable only for local testing against a mock server.
const VERIMAILX_BASE = process.env.VERIMAILX_BASE_URL || 'https://api.verimailx.com';
const BULK_ENDPOINT = `${VERIMAILX_BASE}/bulk-validate`;

// Bulk validation is asynchronous: the submit returns 202 with a job id, and the
// whole list is verified server-side. Nothing here holds a long connection open,
// so the old 150-second gateway ceiling no longer applies and there is no reason
// to chop the list into batches.
const SUBMIT_TIMEOUT_MS = 60_000;
const POLL_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;

// The API documents a 5-10 second polling cadence. Seven keeps us comfortably
// inside even the Free plan's 1 request/second rate limit, and a job needs that
// long anyway to pass controller -> worker -> controller.
const POLL_INTERVAL_MS = 2_000;

// Synchronous fast path. Lists of up to WAIT_MAX_EMAILS are submitted with
// "wait": true; the service then holds the call (up to ~25 s) and answers 200
// with the per-address results inline, so the run needs no polling and no CSV
// download. If the job is not done in time, or the list is longer, the service
// answers 202 exactly as before and the polling path below takes over.
const WAIT_MAX_EMAILS = 100;
// Must comfortably exceed the server's own ~25 s hold. A client-side timeout
// here would leave a job created (and credits reserved) that this run could
// no longer find, so err on the long side.
const WAIT_SUBMIT_TIMEOUT_MS = 45_000;

// Results are saved and charged in batches. One pushData + one charge call per
// address meant two API round-trips per row, which stretched a 20k list into
// tens of minutes of billed run time.
const PUSH_BATCH_SIZE = 500;

// Upper bound on how long to wait for a job. The Actor's own run timeout is the
// real limit; this only stops a wedged job from polling forever.
const MAX_POLL_MS = 6 * 60 * 60 * 1000;

// Pay-per-event charge fired once per address that comes back with a verdict.
const CHARGE_EVENT = 'email-verified';

// Set FREE_TIER_LIMIT on an Actor to run it as a free, capped edition: at most
// this many addresses per run, and nothing is ever charged. Left unset, the
// Actor runs unlimited and bills per verified address.
const FREE_TIER_LIMIT = Number.parseInt(process.env.FREE_TIER_LIMIT ?? '', 10);
const isFreeTier = Number.isInteger(FREE_TIER_LIMIT) && FREE_TIER_LIMIT > 0;

// Where free-plan callers are sent instead.
const FREE_ACTOR_URL = 'https://apify.com/cold_email_master/free-email-verifier';

// Apify pays the developer only for runs started by users on a PAID plan — a
// free-plan run still spends Verimailx credits and platform compute, so serving
// one here is verification given away at a loss. The free edition of this same
// code exists for exactly that audience, so free-plan callers are pointed at it
// rather than quietly subsidised.
//
// Fails CLOSED: on the platform, only an explicit "1" gets served.
//
// This started out failing open — a missing APIFY_USER_IS_PAYING was allowed
// through, on the reasoning that Apify only documents what "1" means and a
// platform hiccup should not lock out paying customers. That reasoning was
// wrong for two reasons. Apify's own docs now name this variable as THE way an
// Actor learns the caller's plan (under limited permissions the /users/me
// endpoint is blocked, and the SDK exposes it as Actor.getEnv().userIsPaying),
// so it is a supported guarantee, not a hint. And the failure modes are not
// symmetric in the dark: a wrongly blocked paying customer gets a message
// naming the problem and writes in, while a wrongly served free run is silent
// and simply costs money. Free verification stays available on the free Actor
// either way, so nobody is left without a path.
function isFreePlanCaller() {
    // The free edition IS the free path; it must never gate itself.
    if (isFreeTier) return false;
    // Off the platform (local run, CLI, tests) there is no caller to check and
    // no revenue to protect.
    if (process.env.APIFY_IS_AT_HOME !== '1') return false;
    return process.env.APIFY_USER_IS_PAYING !== '1';
}

// Classify the plan flag without deciding anything — purely for the log line.
function planFlagState() {
    const flag = process.env.APIFY_USER_IS_PAYING;
    if (flag === undefined) return 'absent';
    if (flag === '') return 'empty';
    if (flag === '1') return 'paying';
    return 'not-paying';
}

// The gate above fails open on a missing flag, and failing open is silent by
// design — which makes two very different situations look identical from the
// outside: "the gate ran and correctly let a paying customer through" and
// "Apify stopped setting the variable, so the gate is now a no-op and every
// free run is getting served again". This line is the only way to tell them
// apart after the fact. Grep a run log for `plan-flag=` to see the raw value
// the platform actually sent.
//
// Logged on every run, before the gate decides, so the record exists even for
// runs that are allowed through.
function logPlanFlag() {
    const state = planFlagState();
    const detail = `plan-flag=${state}`
        + ` raw=${JSON.stringify(process.env.APIFY_USER_IS_PAYING ?? null)}`
        + ` user=${process.env.APIFY_USER_ID ?? 'unknown'}`
        + ` onPlatform=${process.env.APIFY_IS_AT_HOME === '1'}`
        + ` edition=${isFreeTier ? 'free' : 'paid'}`;

    // A run on the platform with no plan flag is the case worth noticing: the
    // gate now refuses it, so if the platform ever stops setting the variable
    // this line is what explains a wave of turned-away customers. Off-platform
    // (local/CLI) there is no flag to expect, so that stays at info level.
    if ((state === 'absent' || state === 'empty') && process.env.APIFY_IS_AT_HOME === '1') {
        log.warning(`Apify did not report the caller's plan — refusing the run. ${detail}`);
    } else {
        log.info(detail);
    }
}

// Cap on how much of a remote list file we will read (10 MB).
const MAX_FILE_BYTES = 10 * 1024 * 1024;

// RFC-5322-ish email syntax check. Mirrors the regex used in test.js so the
// local "syntax-only" path agrees with the unit tests.
const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,}$/;

// Looser variant used to pull addresses out of arbitrary CSV/TXT content.
const EMAIL_SCAN_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,}/g;

function isValidSyntax(email) {
    return typeof email === 'string' && EMAIL_REGEX.test(email.trim());
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Map a Verimailx verdict to the Actor's overall verdict.
function mapResult(value) {
    const v = String(value ?? '').toLowerCase();
    if (v === 'valid') return 'valid';
    if (v === 'invalid') return 'invalid';
    // The service now resolves mailboxes behind B2B catch-all domains directly, so
    // such an address normally arrives already judged as valid or invalid and
    // never reaches this branch. Consumer (B2C) catch-alls are out of scope and do
    // still arrive here. A residual 'catch_all' therefore no longer means
    // "we don't inspect these" — it means this particular one could not be
    // resolved, which is still risky rather than unknown. Disposable and
    // role-based mailboxes are deliverable but a bad idea to send to.
    if (v === 'risky' || v === 'catch_all' || v === 'catch-all'
        || v === 'disposable' || v === 'role_based' || v === 'role') return 'risky';
    return 'unknown';
}

// Header names are compared with case, spaces, underscores and punctuation
// stripped, so "Deliverability Score", "deliverability_score" and
// "DeliverabilityScore" all resolve to the same column. The live file uses
// Title Case with spaces; earlier guesses assumed snake_case and silently
// missed every column but Email and Result.
const normaliseKey = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, '');

function pick(row, ...names) {
    for (const name of names) {
        const wanted = normaliseKey(name);
        for (const [key, value] of Object.entries(row)) {
            if (normaliseKey(key) === wanted && value !== undefined && value !== '') return value;
        }
    }
    return undefined;
}

function toBool(value) {
    if (value === undefined || value === null || value === '') return null;
    const v = String(value).trim().toLowerCase();
    if (['true', 'yes', 'y', '1'].includes(v)) return true;
    if (['false', 'no', 'n', '0'].includes(v)) return false;
    return null;
}

function toNumber(value) {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n) : null;
}

// Turn one row of the results CSV into a dataset record.
//
// The results file uses Title Case headers, and two of its columns are not
// booleans: "Role Detected" carries the role name ("support") and
// "Disposable Provider" carries the provider name ("temporary-mail"), each
// empty when it does not apply. There is no catch-all column — that lives in
// the Result value.
function rowToActorResult(row) {
    const email = String(pick(row, 'Email', 'email address', 'address') ?? '').trim().toLowerCase();
    const verdict = String(pick(row, 'Result', 'status') ?? 'unknown');
    const verdictKey = verdict.toLowerCase().replace(/[^a-z]/g, '');

    const roleName = pick(row, 'Role Detected', 'role');
    const disposableProvider = pick(row, 'Disposable Provider', 'disposable');

    const overall = mapResult(verdict);

    return {
        email,
        overall,
        safeToSend: overall === 'valid',
        result: verdict,
        deliverabilityScore: toNumber(pick(row, 'Deliverability Score', 'score')),
        syntaxValid: toBool(pick(row, 'Syntax Valid')) ?? isValidSyntax(email),
        dnsValid: toBool(pick(row, 'DNS Valid')),
        mxValid: toBool(pick(row, 'MX Valid')),
        smtpValid: toBool(pick(row, 'SMTP Valid')),
        catchAll: verdictKey === 'catchall',
        roleName: roleName ? String(roleName) : null,
        disposableProvider: disposableProvider ? String(disposableProvider) : null,
        validationMode: 'full',
        checkedAt: String(pick(row, 'Checked At') ?? new Date().toISOString()),
    };
}

// Turn one inline result from the synchronous ("wait": true) response into the
// same dataset record shape the CSV path produces. The JSON carries booleans
// (is_role_based, is_disposable) where the CSV carried names, so the role is
// taken from the local part and the provider from the domain.
function jsonToActorResult(item) {
    const email = String(pick(item, 'email') ?? '').trim().toLowerCase();
    const verdict = String(pick(item, 'result', 'status') ?? 'unknown');
    const verdictKey = verdict.toLowerCase().replace(/[^a-z]/g, '');
    const overall = mapResult(verdict);

    const smtpCode = toNumber(pick(item, 'smtp_code'));
    const smtpValid = toBool(pick(item, 'smtp_valid')) ?? (smtpCode === null ? null : smtpCode === 250);

    const roleName = pick(item, 'role', 'role_name', 'role_detected');
    const isRole = toBool(pick(item, 'is_role_based'));
    const provider = pick(item, 'disposable_provider');
    const isDisposable = toBool(pick(item, 'is_disposable'));
    const [localPart = '', domain = ''] = email.split('@');

    return {
        email,
        overall,
        safeToSend: overall === 'valid',
        result: verdict,
        deliverabilityScore: toNumber(pick(item, 'deliverability_score', 'score')),
        syntaxValid: toBool(pick(item, 'syntax_valid')) ?? isValidSyntax(email),
        dnsValid: toBool(pick(item, 'dns_valid')),
        mxValid: toBool(pick(item, 'mx_valid')),
        smtpValid,
        catchAll: verdictKey === 'catchall',
        roleName: roleName ? String(roleName) : (isRole ? localPart : null),
        disposableProvider: provider ? String(provider) : (isDisposable ? domain : null),
        validationMode: 'full',
        checkedAt: String(pick(item, 'checked_at') ?? new Date().toISOString()),
    };
}

// Build a syntax-only result for an email when no API key is configured.
// MX / SMTP / flags are null because those checks were not performed, and
// these results are never charged for.
function toSyntaxOnlyResult(email) {
    const passes = isValidSyntax(email);
    return {
        email,
        overall: passes ? 'unknown' : 'invalid',
        safeToSend: false,
        result: passes ? 'unknown' : 'invalid',
        deliverabilityScore: null,
        syntaxValid: passes,
        dnsValid: null,
        mxValid: null,
        smtpValid: null,
        catchAll: null,
        roleName: null,
        disposableProvider: null,
        validationMode: 'syntax-only',
        warning: 'Syntax check only \u2014 no DNS, MX or SMTP verification was performed, and this result was not charged for.',
        checkedAt: new Date().toISOString(),
    };
}

// Build a record for an address the service could not answer for. Same field
// shape as every other record so the dataset schema accepts it.
function toErrorResult(email, message, validationMode) {
    return {
        email,
        overall: 'error',
        safeToSend: false,
        result: 'unknown',
        deliverabilityScore: null,
        syntaxValid: isValidSyntax(email),
        dnsValid: null,
        mxValid: null,
        smtpValid: null,
        catchAll: null,
        roleName: null,
        disposableProvider: null,
        validationMode,
        error: message,
        warning: 'This address could not be verified and was not charged for.',
        checkedAt: new Date().toISOString(),
    };
}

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

// Submit the whole list. Returns 202 with a job id; credits are deducted at
// submission and refunded automatically by the service if the job fails.
async function submitJob(emails, apiKey, { wait = false } = {}) {
    const body = wait ? { emails, wait: true } : { emails };
    const response = await request(BULK_ENDPOINT, {
        method: 'POST',
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    }, wait ? WAIT_SUBMIT_TIMEOUT_MS : SUBMIT_TIMEOUT_MS, 'Verimailx');

    const text = await response.text().catch(() => '');
    if (!response.ok) {
        if (response.status === 402) throw new Error(`Not enough Verimailx credits to verify ${emails.length} address(es). ${text}`);
        if (response.status === 401) throw new Error('Verimailx rejected the API key. Check APIFY-VERIMAILX-API-KEY on this Actor.');
        if (response.status === 429) throw new Error(`Verimailx rate limit reached. ${text}`);
        throw new Error(`Verimailx returned ${response.status}: ${text || response.statusText}`);
    }

    let payload;
    try {
        payload = JSON.parse(text);
    } catch {
        throw new Error(`Verimailx returned a non-JSON response: ${text.slice(0, 200)}`);
    }
    if (!payload?.job_id) throw new Error(`Verimailx accepted the list but returned no job_id: ${text.slice(0, 200)}`);
    return payload;
}

// A 404 straight after submit is expected, not a failure: the service accepts a
// job before it becomes queryable, and the larger the list the longer that takes.
// Giving up after five polls meant abandoning a job roughly 35 seconds in, while
// it was still registering — and the addresses had already been charged against
// the caller's Verimailx credits, so the run failed AND cost them money. Two
// different situations were being treated as one:
//   - never seen yet  -> still registering. Wait, generously.
//   - seen then gone  -> the job really has vanished. Fail fast.
const NOT_FOUND_GRACE_MS = 5 * 60 * 1000;
const MAX_NOT_FOUND_AFTER_SEEN = 15;

// Poll until the job reaches a terminal state.
async function pollJob(statusUrl, apiKey, jobId) {
    const startedAt = Date.now();
    let lastPercent = -1;
    let notFound = 0;
    let everSeen = false;

    log.info(`Polling ${statusUrl} every ${POLL_INTERVAL_MS / 1000}s.`);

    for (;;) {
        if (Date.now() - startedAt > MAX_POLL_MS) {
            throw new Error(`The verification job did not finish within ${Math.round(MAX_POLL_MS / 3600000)} hours.`);
        }

        await sleep(POLL_INTERVAL_MS);

        let payload;
        try {
            const response = await request(statusUrl, {
                headers: { 'X-API-Key': apiKey },
            }, POLL_TIMEOUT_MS, 'Verimailx status');
            const text = await response.text().catch(() => '');

            if (response.status === 404) {
                notFound += 1;
                const waitedMs = Date.now() - startedAt;
                const giveUp = everSeen
                    ? notFound >= MAX_NOT_FOUND_AFTER_SEEN
                    : waitedMs > NOT_FOUND_GRACE_MS;

                if (giveUp) {
                    throw new Error(
                        `The status endpoint does not recognise job ${jobId} after `
                        + `${Math.round(waitedMs / 1000)}s${everSeen ? ', having reported it earlier in this run' : ''}. `
                        + `The submit returned it and the addresses were accepted, so the job is running — `
                        + `but GET ${statusUrl} answers 404, so its results cannot be collected. `
                        + `This is a fault in the verification service, not in this Actor. `
                        + `Response: ${text.slice(0, 200)}`,
                    );
                }

                log.warning(everSeen
                    ? `Job ${jobId} vanished from the status endpoint (${notFound}/${MAX_NOT_FOUND_AFTER_SEEN}); retrying in ${POLL_INTERVAL_MS / 1000}s.`
                    : `Job ${jobId} is still registering ${Math.round(waitedMs / 1000)}s after submit `
                      + `(waiting up to ${Math.round(NOT_FOUND_GRACE_MS / 60000)} min); retrying in ${POLL_INTERVAL_MS / 1000}s.`);
                continue;
            }

            if (!response.ok) {
                // A transient poll failure is not a job failure — keep waiting.
                log.warning(`Status check returned ${response.status}; retrying in ${POLL_INTERVAL_MS / 1000}s.`);
                continue;
            }

            notFound = 0;
            everSeen = true;
            payload = JSON.parse(text);
        } catch (err) {
            if (err?.message?.includes('does not recognise job')) throw err;
            log.warning(`Status check failed (${err?.message ?? err}); retrying in ${POLL_INTERVAL_MS / 1000}s.`);
            continue;
        }

        const percent = Number(payload?.progress_percent);
        if (Number.isFinite(percent) && percent !== lastPercent) {
            lastPercent = percent;
            log.info(`Verifying… ${percent}% (${payload.processed ?? '?'}/${payload.total ?? '?'})`);
        }

        if (payload?.status === 'completed') return payload;
        if (payload?.status === 'failed') {
            throw new Error(`Verimailx reported the job failed: ${payload.error ?? 'no reason given'}. Credits for a failed job are refunded automatically.`);
        }
    }
}

// Minimal RFC 4180 CSV reader: handles quoted fields, escaped quotes and
// embedded newlines. Yields one row (array of fields) at a time.
//
// It is a generator on purpose: building every row, then every record object,
// kept three copies of a large results file alive at once, which is what set
// this Actor's memory floor. Streaming rows lets the run size its memory to the
// file alone, so small runs can use the platform minimum.
function* iterCsvRows(text) {
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < text.length; i += 1) {
        const c = text[i];

        if (inQuotes) {
            if (c === '"') {
                if (text[i + 1] === '"') { field += '"'; i += 1; } else { inQuotes = false; }
            } else {
                field += c;
            }
            continue;
        }

        if (c === '"') { inQuotes = true; continue; }
        if (c === ',') { row.push(field); field = ''; continue; }
        if (c === '\r') continue;
        if (c === '\n') { row.push(field); yield row; row = []; field = ''; continue; }
        field += c;
    }
    if (field !== '' || row.length > 0) { row.push(field); yield row; }
}

// Header row first, then one object per non-empty data row, keyed by header.
function readCsv(text) {
    const rows = iterCsvRows(text);
    const first = rows.next();
    const headers = first.done ? [] : first.value.map((h) => h.trim());

    function* records() {
        for (const r of rows) {
            if (!r.some((v) => v !== '')) continue;
            yield Object.fromEntries(headers.map((h, idx) => [h, (r[idx] ?? '').trim()]));
        }
    }

    return { headers, records: records() };
}

// Pull every address out of a plain-text or CSV body.
function extractEmails(text) {
    return text.match(EMAIL_SCAN_REGEX) ?? [];
}

// Download a remote .csv / .txt list and return the addresses it contains.
async function readEmailsFromUrl(url) {
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok) {
        throw new Error(`Could not download the email list from ${url} — server returned ${response.status} ${response.statusText}.`);
    }

    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_FILE_BYTES) {
        throw new Error(`The file at ${url} is ${Math.round(declaredLength / 1024 / 1024)} MB. The limit is ${MAX_FILE_BYTES / 1024 / 1024} MB — split it into smaller files.`);
    }

    const text = await response.text();
    if (text.length > MAX_FILE_BYTES) {
        throw new Error(`The file at ${url} exceeds the ${MAX_FILE_BYTES / 1024 / 1024} MB limit — split it into smaller files.`);
    }

    return extractEmails(text);
}

// Read addresses out of an existing Apify dataset.
async function readEmailsFromDataset(datasetId, field) {
    const dataset = await Actor.openDataset(datasetId, { forceCloud: true });
    const { items } = await dataset.getData();
    const collected = [];

    for (const item of items) {
        if (field) {
            const value = item?.[field];
            if (typeof value === 'string') collected.push(...extractEmails(value));
            continue;
        }
        for (const value of Object.values(item ?? {})) {
            if (typeof value === 'string') collected.push(...extractEmails(value));
        }
    }

    return collected;
}

// Append without spreading: `push(...list)` passes every element as a function
// argument and overflows the call stack at roughly 120k items, which crashed
// runs on large pasted lists and big files.
function appendAll(target, items) {
    for (const item of items) target.push(item);
}

// Gather addresses from every input source the actor accepts.
async function collectEmails(input) {
    const collected = [];

    if (typeof input?.email === 'string' && input.email.trim()) {
        collected.push(input.email.trim());
    }

    if (Array.isArray(input?.emails)) {
        appendAll(collected, input.emails.filter((e) => typeof e === 'string'));
    }

    if (typeof input?.emailFileUrl === 'string' && input.emailFileUrl.trim()) {
        const fromFile = await readEmailsFromUrl(input.emailFileUrl.trim());
        log.info(`Read ${fromFile.length} address(es) from ${input.emailFileUrl.trim()}`);
        appendAll(collected, fromFile);
    }

    if (typeof input?.datasetId === 'string' && input.datasetId.trim()) {
        const fromDataset = await readEmailsFromDataset(input.datasetId.trim(), input.datasetField?.trim());
        log.info(`Read ${fromDataset.length} address(es) from dataset ${input.datasetId.trim()}`);
        appendAll(collected, fromDataset);
    }

    return collected;
}

// Set LEGACY_REDIRECT=1 on a retired copy of this Actor (the old $0.30 listing
// builds from this same repo). Such runs stop at once, verify nothing, push
// nothing and charge nothing, and fail with a message naming the replacement so
// that callers' automations surface it instead of silently getting
// syntax-only results.
const REPLACEMENT_ACTOR_URL = 'https://apify.com/cold_email_master/bulk-email-verifier-validator';

async function main() {
    await Actor.init();

    if (process.env.LEGACY_REDIRECT === '1') {
        const message = 'This Actor is retired and no longer verifies emails. '
            + `Use cold_email_master/bulk-email-verifier-validator instead: ${REPLACEMENT_ACTOR_URL} `
            + '(same input fields, full SMTP/MX verification with B2B catch-all resolution).';
        log.warning('='.repeat(78));
        log.warning(message);
        log.warning('='.repeat(78));
        await Actor.fail(message);
        return;
    }

    logPlanFlag();

    // Checked before anything else: no input read, no API call, no credits spent.
    if (isFreePlanCaller()) {
        log.warning('='.repeat(78));
        log.warning('This Actor is available to users on a paid Apify plan.');
        log.warning('Nothing was verified and nothing was charged.');
        log.warning('');
        log.warning('Free verification, same checks, up to 50 addresses per run:');
        log.warning(FREE_ACTOR_URL);
        log.warning('='.repeat(78));
        // Exit SUCCEEDED with a status message rather than failing: this is a
        // pricing boundary, not an error, and Apify counts failed runs against
        // the Actor's quality score.
        await Actor.exit(
            'Requires a paid Apify plan. For free verification (50 addresses per run) use '
            + 'apify.com/cold_email_master/free-email-verifier. On a paid plan and seeing '
            + 'this? Report it through the Actor Issues tab — the log line starting '
            + '"plan-flag=" says what the platform reported.',
        );
        return;
    }

    const apiKey = process.env[API_KEY_ENV];
    const hasApiKey = Boolean(apiKey);
    if (!hasApiKey) {
        log.warning('='.repeat(78));
        log.warning(`${API_KEY_ENV} is not set, so full verification is unavailable.`);
        log.warning('This run performs SYNTAX CHECKS ONLY — no DNS, MX or SMTP verification.');
        log.warning('Nothing will be charged for these results.');
        log.warning('='.repeat(78));
    }

    let input;
    try {
        input = await Actor.getInput();
    } catch (err) {
        log.error(`Failed to read input: ${err.message}`);
        await Actor.exit(1);
        return;
    }

    let rawEmails;
    try {
        rawEmails = await collectEmails(input);
    } catch (err) {
        log.error(err.message);
        await Actor.fail(err.message);
        return;
    }

    const deduped = [...new Set(rawEmails
        .filter((e) => typeof e === 'string' && e.trim().length > 0)
        .map((e) => e.trim().toLowerCase()))];
    const dropped = rawEmails.length - deduped.length;
    if (dropped > 0) log.warning(`Skipped ${dropped} empty or duplicate input item(s).`);

    let emails = deduped;
    if (isFreeTier && deduped.length > FREE_TIER_LIMIT) {
        emails = deduped.slice(0, FREE_TIER_LIMIT);
        log.warning('='.repeat(78));
        log.warning(`This free Actor verifies up to ${FREE_TIER_LIMIT} addresses per run.`);
        log.warning(`You submitted ${deduped.length}, so ${deduped.length - FREE_TIER_LIMIT} were NOT checked.`);
        log.warning('For unlimited runs at $0.70 per 1,000, use the full version:');
        log.warning('https://apify.com/cold_email_master/bulk-email-verifier-validator');
        log.warning('='.repeat(78));
    }

    if (emails.length === 0) {
        const message = 'No email addresses found. Provide them via "email", "emails", "emailFileUrl", or "datasetId".';
        log.error(message);
        await Actor.fail(message);
        return;
    }

    let saved = 0;
    let charged = 0;
    let limitReached = false;

    // Save a batch of records; when eventName is given, charge for each saved
    // record in the same call. The SDK pushes only as many items as the user's
    // spending limit still covers and charges exactly those, so a record is never
    // charged without being saved, nor saved past the limit unpaid.
    const pushBatch = async (batch, eventName) => {
        if (batch.length === 0 || limitReached) return;
        try {
            // Count our own event directly. ChargeResult.chargedCount sums every
            // event charged for the push (including apify-default-dataset-item
            // when it is configured), so it reads 2x the address count.
            const manager = Actor.getChargingManager();
            const before = eventName ? manager.getChargedEventCount(eventName) : 0;
            const result = await Actor.pushData(batch, eventName);
            const chargedNow = eventName ? manager.getChargedEventCount(eventName) - before : 0;
            charged += chargedNow;
            if (eventName && result?.eventChargeLimitReached) {
                // At the limit the SDK saves only the items it could charge.
                saved += chargedNow;
                limitReached = true;
                log.warning(`Reached the maximum cost you set for this run after ${saved} result(s); stopping here.`);
            } else {
                // Below the limit the whole batch is saved. (Off-platform, or
                // without pay-per-event, nothing is charged but all is saved.)
                saved += batch.length;
            }
        } catch (pushError) {
            log.error(`Could not save a batch of ${batch.length} result(s) (first: ${batch[0]?.email}): ${pushError?.message ?? pushError}`);
        }
    };

    // Uncharged records (syntax-only and errors), saved in batches.
    const pushUncharged = async (records) => {
        for (let i = 0; i < records.length; i += PUSH_BATCH_SIZE) {
            await pushBatch(records.slice(i, i + PUSH_BATCH_SIZE));
        }
    };

    // Syntax-only path: no API calls, no charges.
    if (!hasApiKey) {
        log.info(`Checking ${emails.length} address(es), syntax only.`);
        await pushUncharged(emails.map(toSyntaxOnlyResult));
        log.info(`Done. saved=${saved} charged=0`);
        await Actor.exit();
        return;
    }

    const edition = isFreeTier ? ' (free edition, not charged)' : '';
    log.info(`Submitting ${emails.length} address(es) for verification${edition}...`);

    const useWait = emails.length <= WAIT_MAX_EMAILS;
    let job;
    try {
        job = await submitJob(emails, apiKey, { wait: useWait });
    } catch (err) {
        log.error(err.message);
        await Actor.fail(err.message);
        return;
    }

    // Charge only for addresses that reached a verdict, and only for records
    // that were saved. The free edition never charges.
    const eventName = isFreeTier ? undefined : CHARGE_EVENT;

    // Fast path: the service finished within the wait window and returned the
    // results inline. Results are matched by email, never by position: the
    // order is not guaranteed and addresses come back lowercased.
    if (job?.status === 'completed' && Array.isArray(job.results)) {
        log.info(`Job ${job.job_id ?? '?'} completed synchronously: ${job.results.length} result(s), ${job.credits_used ?? '?'} credit(s) used.`);
        if (job.summary) {
            const s = job.summary;
            log.info(`Verified: valid=${s.valid ?? 0} invalid=${s.invalid ?? 0} unknown=${s.unknown ?? 0} catch_all=${s.catch_all ?? 0} disposable=${s.disposable ?? 0} role=${s.role ?? 0}`);
        }
        const wanted = new Set(emails);
        const seen = new Set();
        let fastBatch = [];
        for (const item of job.results) {
            if (limitReached) break;
            const record = jsonToActorResult(item);
            if (!record.email || seen.has(record.email)) continue;
            seen.add(record.email);
            fastBatch.push(record);
            if (fastBatch.length >= PUSH_BATCH_SIZE) {
                await pushBatch(fastBatch, eventName);
                fastBatch = [];
            }
        }
        await pushBatch(fastBatch, eventName);

        const missingFast = limitReached ? 0 : [...wanted].filter((e) => !seen.has(e)).length;
        if (missingFast > 0) log.warning(`${missingFast} submitted address(es) were not present in the results.`);

        log.info(`Done. saved=${saved} charged=${charged} of ${emails.length} submitted.`);
        if (saved === 0) {
            await Actor.fail('No results could be saved. See the log for details.');
            return;
        }
        await Actor.exit();
        return;
    }

    if (useWait) log.info('Not finished within the wait window; continuing by polling.');

    log.info(`Job ${job.job_id} accepted: ${job.total ?? emails.length} address(es), ${job.credits_used ?? '?'} credit(s) reserved, ${job.credits_remaining ?? '?'} remaining.`);
    log.info('Verification runs server-side. This Actor polls until it finishes — no need to keep anything open.');

    // Always poll the documented public endpoint, built from the job id.
    //
    // The submit response carries its own `status_url`, and following it is the
    // obvious thing to do — but in practice that field has come back pointing at
    // an internal host over plain http, which is unroutable from here and is not
    // something any API consumer should be handed. The public base is documented
    // and stable, so it is the safer source of truth. A mismatch is logged rather
    // than followed, so the leak stays visible without breaking the run.
    const statusUrl = `${BULK_ENDPOINT}?job_id=${encodeURIComponent(job.job_id)}`;
    if (job.status_url && !String(job.status_url).startsWith(VERIMAILX_BASE)) {
        log.warning(`The API returned status_url "${job.status_url}", which is not on ${VERIMAILX_BASE}. Ignoring it and polling the documented endpoint instead.`);
    }

    let final;
    try {
        final = await pollJob(statusUrl, apiKey, job.job_id);
    } catch (err) {
        log.error(err.message);
        await pushUncharged(emails.map((email) => toErrorResult(email, err.message, 'full')));
        await Actor.fail(err.message);
        return;
    }

    if (final.summary) {
        const s = final.summary;
        log.info(`Verified: valid=${s.valid ?? 0} invalid=${s.invalid ?? 0} unknown=${s.unknown ?? 0} catch_all=${s.catch_all ?? 0} disposable=${s.disposable ?? 0} role=${s.role ?? 0}`);
    }

    if (!final.download_url) {
        const message = 'The job completed but returned no download_url, so there are no per-address results to save.';
        log.error(message);
        await Actor.fail(message);
        return;
    }

    let csvText;
    try {
        const response = await request(final.download_url, {}, DOWNLOAD_TIMEOUT_MS, 'Results download');
        if (!response.ok) throw new Error(`Results download returned ${response.status} ${response.statusText}.`);
        csvText = await response.text();
    } catch (err) {
        const message = `Could not download the results: ${err?.message ?? err}. The link is valid for ${final.download_url_expires_in ?? 3600}s — the job itself succeeded, so you can retrieve it manually with job_id ${final.job_id}.`;
        log.error(message);
        await Actor.fail(message);
        return;
    }

    const { headers, records } = readCsv(csvText);
    // Logged so the exact column names of a real results file are visible in
    // the run log rather than inferred.
    log.info(`Results CSV columns: ${headers.join(', ') || '(none)'}`);

    let rowCount = 0;
    let batch = [];
    for (const record of records) {
        if (limitReached) break;
        rowCount += 1;
        batch.push(rowToActorResult(record));
        if (batch.length >= PUSH_BATCH_SIZE) {
            await pushBatch(batch, eventName);
            batch = [];
        }
    }
    await pushBatch(batch, eventName);
    csvText = null;

    if (rowCount === 0) {
        const message = 'The results file contained no rows.';
        log.error(message);
        await Actor.fail(message);
        return;
    }

    const missing = limitReached ? 0 : emails.length - rowCount;
    if (missing > 0) {
        log.warning(`${missing} submitted address(es) were not present in the results file.`);
    }

    log.info(`Done. saved=${saved} charged=${charged} of ${emails.length} submitted.`);

    if (saved === 0) {
        await Actor.fail('No results could be saved. See the log for details.');
        return;
    }

    await Actor.exit();
}

main().catch(async (err) => {
    log.error(`Fatal: ${err?.stack ?? err}`);
    try { await Actor.exit(1); } catch { /* noop */ }
    process.exit(1);
});
