// Is this job still open?
//
// Two moments use this:
//  - discovery: before a new job is added to the board, drop adverts that have
//    clearly closed (a stated deadline that has passed, a 404/410, or a page
//    that says it is closed), so nobody spends an application on them;
//  - just before an application goes out (verifyJobLive), in case the job
//    closed since it was found.
// Both err on the side of "open": only a clear signal drops a job. A bot wall,
// a timeout or a page we cannot read keeps it.

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const { BlockList, isIP } = require('node:net');

const DEAD_STATUS = new Set([404, 410]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_PAGE_BYTES = 600000;
const NON_PUBLIC = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3]
]) NON_PUBLIC.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]
]) NON_PUBLIC.addSubnet(address, prefix, 'ipv6');
const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet('2000::', 3, 'ipv6');

function isPublicAddress(address, family) {
  if (family === 4) return !NON_PUBLIC.check(address, 'ipv4');
  return family === 6 && GLOBAL_IPV6.check(address, 'ipv6') && !NON_PUBLIC.check(address, 'ipv6');
}

// Advert links come from third parties. Filter the addresses the socket can
// actually use, rather than checking DNS separately and letting it resolve again.
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const allowed = addresses.filter(({ address, family }) => isPublicAddress(address, family));
    if (!allowed.length) return callback(new Error('The advert does not resolve to a public address'));
    if (options.all) return callback(null, allowed);
    callback(null, allowed[0].address, allowed[0].family);
  });
}

async function readAdvertPage(url, signal, redirects = 0) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
      (family && !isPublicAddress(hostname, family))) {
    throw new Error('The advert does not use a public web address');
  }
  const transport = url.protocol === 'https:' ? https : http;
  const res = await new Promise((resolve, reject) => {
    const req = transport.get(url, {
      agent: false,
      lookup: publicLookup,
      signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; JobPilot/1.0)' }
    }, resolve);
    req.once('error', reject);
  });
  const status = res.statusCode;
  if (REDIRECT_STATUS.has(status) && res.headers.location) {
    res.destroy();
    if (redirects >= 5) throw new Error('The advert redirected too many times');
    return readAdvertPage(new URL(res.headers.location, url), signal, redirects + 1);
  }
  if (status < 200 || status >= 300) {
    res.destroy();
    return { status, html: '' };
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    const remaining = MAX_PAGE_BYTES - size;
    chunks.push(chunk.subarray(0, remaining));
    size += chunk.length;
    if (size >= MAX_PAGE_BYTES) break;
  }
  return { status, html: Buffer.concat(chunks).toString('utf8') };
}
// Phrases job boards/ATSs show on a closed posting. Deliberately exact: live
// adverts say things like "Once the position is filled, we will close the
// advert", which a looser pattern would wrongly read as closed.
const DEAD_PATTERNS = /no longer accepting applications|this (job|position|posting|vacancy|role|internship) (is no longer|has been) (available|active|filled|removed|closed)|this (job|position|posting|vacancy|role|internship) is closed|position has been filled|job (has )?expired|posting (is )?(closed|expired|removed)|applications (are|have) (now )?closed|vacature is gesloten|this job has closed|job posting is (no longer|not) available|this job is not available|the (job|position) you are looking for (is no longer available|no longer exists|has expired)/i;

// Machine-readable signals in the page source. Job sites mark postings for
// Google for Jobs with schema.org JobPosting data, whose validThrough is the
// date the advert ends. Ignore generic "expired" flags outside a JobPosting:
// they may describe a login session or an unrelated part of the page.
function structuredClosed(html, nowMs = Date.now()) {
  const src = String(html || '').slice(0, 600000);
  const postings = [];
  const blocks = src.match(/<script[^>]*application\/ld\+json[^>]*>[\s\S]*?<\/script>/gi) || [];
  const walk = node => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const types = [].concat(node['@type'] || []);
    if (types.some(type => /^(?:https?:\/\/schema\.org\/)?JobPosting$/i.test(type))) postings.push(node);
    if (node['@graph']) walk(node['@graph']);
  };
  for (const b of blocks) {
    try { walk(JSON.parse(b.replace(/^<script[^>]*>|<\/script>$/gi, ''))); } catch { /* not valid JSON: skip */ }
  }
  // One posting on the page, with an end date: the advert itself. A list of
  // postings is a search page and proves nothing about this job.
  if (postings.length !== 1) return null;
  const { expired, validThrough } = postings[0];
  if (expired === true) return 'the advert is marked as expired';
  if (typeof validThrough !== 'string') return null;
  const timestamp = Date.parse(validThrough);
  let end = timestamp;
  if (Number.isNaN(end)) return null;
  // A date with no time ("2026-11-19") means open through that whole day.
  if (/^\d{4}-\d{2}-\d{2}$/.test(validThrough.trim())) end += 86400000;
  // A whole extra day of grace, so time zones never close a job early.
  return nowMs > end + 86400000 ? `the advert ended on ${new Date(timestamp).toISOString().slice(0, 10)}` : null;
}

// Page text without scripts, styles and tags, so a phrase that only lives in
// a hidden template or a script string can't mark a live job as closed.
function visibleText(html) {
  return String(html || '')
    .slice(0, 400000)
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');
}

// Three answers, never two:
//   open    — we read the advert itself and it is up;
//   closed  — a clear signal: removed page, closed wording, a passed end date;
//   unknown — we could not tell (a bot wall, a timeout, or a page the site
//             builds in the browser, like Naukri's, which arrives empty).
// `live` stays true for open and unknown, so only a clear signal ever drops a
// job; unknown is shown on the card so nobody mistakes it for "checked".
// `reason` is shown to the person using JobPilot, so it is plain English.
const open = reason => ({ live: true, verdict: 'open', reason });
const closed = reason => ({ live: false, verdict: 'closed', reason });
const unknown = reason => ({ live: true, verdict: 'unknown', reason });

// An end date the job source gave us (JSearch's job_offer_expiration), with
// a day of grace for time zones. Free: no page fetch.
function expiryPassed(job, nowMs = Date.now()) {
  const end = Date.parse(job && job.expiresAt || '');
  return !Number.isNaN(end) && nowMs > end + 86400000 ? new Date(end) : null;
}

// LinkedIn rate-limits its normal job page (429/999) quickly, but has a much
// lighter public page for one job that says "No longer accepting
// applications" on a closed advert. Checked 2026-12.
function linkedInGuestUrl(url) {
  const m = /linkedin\.com\/jobs\/view\/(?:[^/?#]*?-)?(\d{6,})(?:[/?#]|$)/i.exec(String(url || ''));
  return m ? `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${m[1]}` : null;
}

// Did we actually read the advert? An empty page shell, or a page that never
// mentions the job's title, proves nothing about the job.
function readTheAdvert(text, job) {
  if (text.trim().length < 300) return false;
  const words = String(job.title || '').toLowerCase().match(/[a-z0-9+#]{3,}/g) || [];
  if (!words.length) return true;
  const t = text.toLowerCase();
  const found = words.filter(w => t.includes(w)).length;
  return found / words.length >= 0.6;
}

async function verifyJobLive(job, { timeoutMs = 12000 } = {}) {
  const ended = expiryPassed(job);
  if (ended) return closed(`the advert ended on ${ended.toISOString().slice(0, 10)}`);
  // The company's own job page first, when the source gave one. If we can't
  // read that, the main link may still tell us.
  const urls = [...new Set([job.checkUrl, job.url].filter(Boolean))];
  let answer = unknown('there was no advert to check');
  for (const url of urls) {
    answer = await checkAdvert(url, job, timeoutMs);
    if (answer.verdict !== 'unknown') break;
  }
  return answer;
}

async function checkAdvert(url, job, timeoutMs) {
  try {
    const read = async u => readAdvertPage(new URL(u), AbortSignal.timeout(timeoutMs));
    let page = await read(url);
    if (DEAD_STATUS.has(page.status)) return closed('the advert has been taken down');
    const ok = p => p.status >= 200 && p.status < 300;
    if (!ok(page)) {
      const guest = linkedInGuestUrl(url);
      if (guest) page = await read(guest);
      if (DEAD_STATUS.has(page.status)) return closed('the advert has been taken down');
      // Bot walls / rate limits (LinkedIn 999/429, Cloudflare 403) prove nothing
      if (!ok(page)) return unknown('the site would not let us look');
    }
    const { html } = page;
    const text = visibleText(html);
    if (DEAD_PATTERNS.test(text)) return closed('the advert says the job has been filled or closed');
    const ended2 = structuredClosed(html);
    if (ended2) return closed(ended2);
    if (!readTheAdvert(text, job)) return unknown("the site builds its page in the browser, so we couldn't read the advert");
    return open('the advert is still up');
  } catch (err) {
    return unknown(err.name === 'TimeoutError' || err.cause?.name === 'TimeoutError'
      ? 'the site did not answer in time' : 'we could not reach the site');
  }
}

// ---------- Stated application deadlines ----------

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON = '(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const DEADLINE_WORDS = /\b(deadline|closing date|apply by|apply before|applications? close[sd]?(?: on)?|closes on|last date(?: to apply)?)\b\s*(?:(?:has been\s+)?(?:extended|moved)\s+to\b|is\b|date\b)?\s*[:\-–]?\s*/gi;
// Only unambiguous dates with a year: "16 Nov 2026", "Nov 16, 2026",
// "2026-11-16". Slashed dates (dd/mm vs mm/dd) are skipped on purpose.
const DATE_FORMS = [
  [new RegExp(`^(?:[a-z]+,?\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MON},?\\s+(\\d{4})`, 'i'), m => [m[3], m[2], m[1]]],
  [new RegExp(`^(?:[a-z]+,?\\s+)?${MON}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})`, 'i'), m => [m[3], m[1], m[2]]],
  [/^(\d{4})-(\d{2})-(\d{2})\b/, m => [m[1], MONTHS[Number(m[2]) - 1], m[3]]]
];

// Use the latest stated deadline. An advert may list its original deadline
// alongside an extension, so an earlier date alone cannot establish closure.
function statedDeadline(text) {
  const t = String(text || '');
  let latest = null;
  DEADLINE_WORDS.lastIndex = 0;
  let k;
  while ((k = DEADLINE_WORDS.exec(t))) {
    const rest = t.slice(k.index + k[0].length, k.index + k[0].length + 40);
    for (const [re, parts] of DATE_FORMS) {
      const m = re.exec(rest);
      if (!m) continue;
      const [y, mon, d] = parts(m);
      const mi = MONTHS.indexOf(String(mon).toLowerCase().slice(0, 3));
      const year = Number(y), day = Number(d);
      if (mi < 0 || day < 1 || day > 31 || year < 2000 || year > 2100) break;
      const date = new Date(Date.UTC(year, mi, day));
      if (date.getUTCMonth() !== mi) break;
      if (!latest || date > latest) latest = date;
      break;
    }
  }
  return latest;
}

// A whole extra day of grace, so time zones never close a job early.
function deadlinePassed(text, nowMs = Date.now()) {
  const d = statedDeadline(text);
  if (!d) return null;
  return nowMs > d.getTime() + 2 * 86400000 ? d : null;
}

// ---------- Discovery-time filter ----------

// Splits jobs into the ones to keep and the ones that have clearly closed,
// each dropped job with a plain-English reason. Page checks run a few at a
// time with a short timeout; anything uncertain is kept, and listed in
// `unsure` so the board can say so.
async function filterOpenJobs(jobs, { concurrency = 4, timeoutMs = 8000, checkPages = true } = {}) {
  const open = [];
  const dropped = [];
  const toCheck = [];
  for (const job of jobs) {
    const past = deadlinePassed(job.description);
    const ended = expiryPassed(job);
    if (past) dropped.push({ job, reason: `its application deadline (${past.toISOString().slice(0, 10)}) has passed` });
    else if (ended) dropped.push({ job, reason: `the advert ended on ${ended.toISOString().slice(0, 10)}` });
    else toCheck.push(job);
  }
  if (!checkPages) return { open: toCheck, dropped, unsure: [] };

  const verdicts = new Map();
  let next = 0;
  async function worker() {
    while (next < toCheck.length) {
      const job = toCheck[next++];
      verdicts.set(job, await verifyJobLive(job, { timeoutMs }));
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, toCheck.length) }, worker));
  // `unsure`: kept, but we couldn't confirm they are open (a subset of open).
  const unsure = [];
  for (const job of toCheck) {
    const v = verdicts.get(job);
    if (v && !v.live) dropped.push({ job, reason: v.reason });
    else {
      open.push(job);
      if (!v || v.verdict === 'unknown') unsure.push({ job, reason: v ? v.reason : 'we could not check it' });
    }
  }
  return { open, dropped, unsure };
}

module.exports = { verifyJobLive, filterOpenJobs, statedDeadline, deadlinePassed, structuredClosed, expiryPassed, linkedInGuestUrl, readTheAdvert, DEAD_PATTERNS, visibleText };
