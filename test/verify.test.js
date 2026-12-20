// "Is this job still open?" — deadline parsing, closed-page phrases, and the
// discovery-time filter. Uses a local HTTP server; nothing leaves the machine.
const test = require('node:test');
const assert = require('node:assert');
const dns = require('node:dns');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// Before any server code loads: db.js picks its folder once, and must never
// pick the person's real one.
process.env.JOBPILOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jobpilot-verify-'));

const { statedDeadline, deadlinePassed, filterOpenJobs, verifyJobLive, DEAD_PATTERNS, visibleText } = require('../server/verify');

const NOW = Date.UTC(2026, 10, 18); // 18 Nov 2026

function connectToFixture(t, server) {
  const get = http.get;
  return t.mock.method(http, 'get', (url, options, callback) => {
    assert.strictEqual(url.hostname, 'jobs.example');
    return get({ host: '127.0.0.1', port: server.address().port, path: url.pathname }, callback);
  });
}

test('reads unambiguous deadlines and ignores vague ones', () => {
  assert.strictEqual(statedDeadline('Application deadline: 16 Nov 2026 23:59 CET').toISOString().slice(0, 10), '2026-11-16');
  assert.strictEqual(statedDeadline('Apply by November 30, 2026.').toISOString().slice(0, 10), '2026-11-30');
  assert.strictEqual(statedDeadline('Closing date: 2026-12-01').toISOString().slice(0, 10), '2026-12-01');
  assert.strictEqual(statedDeadline('Closing date: Friday 5th December 2026').toISOString().slice(0, 10), '2026-12-05');
  // Real live advert: "no deadline, rolling basis" must not be read as a date.
  assert.strictEqual(statedDeadline('There is no deadline for this role, as we recruit on a rolling basis.'), null);
  assert.strictEqual(statedDeadline('Deadline: 05/12/2026'), null); // dd/mm vs mm/dd: skipped
  assert.strictEqual(statedDeadline('Apply by 2026-02-30'), null);
  assert.strictEqual(statedDeadline('Deadline: 31 April 2026'), null);
  assert.strictEqual(statedDeadline('We grew 300% until 2025'), null);
});

test('a deadline only counts as passed after a full day of grace', () => {
  assert.ok(deadlinePassed('deadline: 16 Nov 2026', NOW + 1));
  assert.strictEqual(deadlinePassed('deadline: 17 Nov 2026', NOW), null);
  assert.strictEqual(deadlinePassed('deadline: 30 Nov 2026', NOW), null);
});

test('an advert with an extended deadline stays open through the later date', () => {
  const description = 'Application deadline: 1 Dec 2026. Deadline extended to 31 Dec 2026.';
  assert.strictEqual(statedDeadline(description).toISOString().slice(0, 10), '2026-12-31');
  assert.strictEqual(deadlinePassed(description, Date.UTC(2026, 11, 20)), null);
  assert.strictEqual(deadlinePassed(description, Date.UTC(2027, 0, 3)).toISOString().slice(0, 10), '2026-12-31');
});

test('closed-page phrases are exact enough not to catch live adverts', () => {
  assert.ok(DEAD_PATTERNS.test('This job is no longer accepting applications'));
  assert.ok(DEAD_PATTERNS.test('This position has been filled.'));
  assert.ok(DEAD_PATTERNS.test('Applications are now closed'));
  assert.ok(!DEAD_PATTERNS.test('Once the position is filled, we will close the advert.'));
  assert.ok(!DEAD_PATTERNS.test('Your session has expired cookies')); // "expired" alone is not enough
  assert.strictEqual(visibleText('<p>Open</p><script>"job has expired"</script>').trim(), 'Open');
});

test('filterOpenJobs drops closed adverts and keeps anything uncertain', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/gone') { res.statusCode = 410; return res.end(); }
    if (req.url === '/filled') return res.end('<h1>Sorry, this position has been filled</h1>');
    if (req.url === '/blocked') { res.statusCode = 403; return res.end(); }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'http://127.0.0.1/private' });
      return res.end();
    }
    if (req.url === '/hidden') return res.end('<p>Apply now</p><script>t="this job has closed"</script>');
    return res.end('<h1>Apply now</h1><p>Once the position is filled, we will close the advert.</p>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const get = connectToFixture(t, server);
  const job = (id, path, description = '') => ({ id, url: `http://jobs.example${path}`, description });
  try {
    const { open, dropped } = await filterOpenJobs([
      job('live', '/live'),
      job('gone', '/gone'),
      job('filled', '/filled'),
      job('blocked', '/blocked'),
      job('redirect', '/redirect'),
      job('hidden', '/hidden'),
      job('late', '/live', 'Application deadline: 1 Jan 2020'),
      { id: 'nourl', description: '' }
    ], { timeoutMs: 3000 });
    assert.deepStrictEqual(open.map(j => j.id).sort(), ['blocked', 'hidden', 'live', 'nourl', 'redirect']);
    assert.strictEqual(get.mock.callCount(), 6, 'the redirect to localhost was not followed');
    const why = Object.fromEntries(dropped.map(d => [d.job.id, d.reason]));
    assert.match(why.gone, /taken down/);
    assert.match(why.filled, /filled or closed/);
    assert.match(why.late, /deadline \(2020-01-01\) has passed/);
  } finally {
    server.close();
  }
});

test('advert checks refuse non-public destinations without treating the job as closed', async t => {
  const lookup = t.mock.method(dns, 'lookup', (host, options, callback) => {
    callback(null, [{ address: '127.0.0.1', family: 4 }]);
  });
  const reason = 'we could not reach the site';
  assert.deepStrictEqual(await verifyJobLive({ url: 'http://jobs.example/' }), { live: true, verdict: 'unknown', reason });
  assert.strictEqual(lookup.mock.callCount(), 1);
  assert.deepStrictEqual(await verifyJobLive({ url: 'http://[::1]/' }), { live: true, verdict: 'unknown', reason });
  assert.strictEqual(lookup.mock.callCount(), 1);
});

test('reads the end date and expired flags job sites put in the page source', () => {
  const { structuredClosed } = require('../server/verify');
  const ld = obj => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
  const posting = end => ({ '@context': 'https://schema.org', '@type': 'JobPosting', title: 'x', validThrough: end });
  const now = Date.parse('2026-11-20T12:00:00Z');
  assert.match(structuredClosed(ld(posting('2026-11-10')), now), /ended on 2026-11-10/);
  assert.strictEqual(structuredClosed(ld(posting('2026-11-26 23:59:59')), now), null, 'still open');
  assert.strictEqual(structuredClosed(ld(posting('2026-11-19')), now), null, 'a day of grace');
  assert.strictEqual(structuredClosed(ld([posting('2026-11-10'), posting('2026-11-11')]), now), null, 'a list of postings proves nothing');
  assert.match(structuredClosed(ld({ '@graph': [posting('2026-11-01')] }), now), /ended/);
  assert.match(structuredClosed(ld({ '@type': 'JobPosting', expired: true })), /expired/);
  assert.strictEqual(structuredClosed('<h1>Apply now</h1><script>const session = {"expired":true};</script>'), null);
  assert.strictEqual(structuredClosed(ld([{ '@type': 'JobPosting', expired: true }, posting('2026-11-26')])), null);
  assert.ok(DEAD_PATTERNS.test('Job posting is not available'));
});

test('re-checking saved jobs moves closed ones to Closed and keeps the rest', async t => {
  process.env.GROQ_API_KEY = ''; process.env.OPENAI_API_KEY = ''; process.env.ANTHROPIC_API_KEY = '';
  const server = http.createServer((req, res) => {
    if (req.url === '/expired') return res.end('<title>Job posting is not available</title>');
    if (req.url === '/ended') return res.end(`<script type="application/ld+json">{"@type":"JobPosting","validThrough":"2026-01-01"}</script><h1>Apply</h1>`);
    return res.end('<h1>Apply now</h1>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  connectToFixture(t, server);
  const base = 'http://jobs.example';
  try {
    const db = require('../server/db');
    const batch = require('../server/batch');
    const d = db.load();
    d.applications = [
      { id: 'a', title: 'A', company: 'X', status: 'discovered', url: `${base}/expired`, description: '' },
      { id: 'b', title: 'B', company: 'Y', status: 'discovered', url: `${base}/ended`, description: '' },
      { id: 'c', title: 'C', company: 'Z', status: 'discovered', url: `${base}/open`, description: '' },
      { id: 'd', title: 'D', company: 'W', status: 'applied', appliedAt: Date.now(), url: `${base}/expired`, description: '' }
    ];
    db.save();
    const r = await batch.recheckSavedJobs({ maxAgeMs: 0 });
    assert.strictEqual(r.checked, 3, 'applied jobs are left alone');
    assert.deepStrictEqual(r.closed.map(c => c.id).sort(), ['a', 'b']);
    const by = Object.fromEntries(db.load().applications.map(a => [a.id, a]));
    assert.strictEqual(by.a.status, 'closed');
    assert.strictEqual(by.c.status, 'discovered');
    assert.ok(by.c.checkedAt, 'open ones are marked as checked');
    assert.strictEqual(by.d.status, 'applied');
    const again = await batch.recheckSavedJobs();
    assert.strictEqual(again.checked, 0, 'recently checked jobs are not re-read');
  } finally { server.close(); }
});

// Real wording, fetched 2026-12: LinkedIn's public page for a closed job,
// Apna's expired page, and Indeed's notice (quoted by many job seekers).
const REAL_CLOSED = [
  'See who Accenture in India has hired for this role No longer accepting applications Report this job',
  'Freshers only This job has expired They are no longer accepting applications',
  'This job has expired on Indeed. Reasons could include: the employer is not accepting applications'
];
const ADVERT = `<h1>Machine Learning Intern</h1><p>${'We are hiring a machine learning intern to build models in Python. '.repeat(8)}</p>`;

test('three answers: open, closed, or could not check', async t => {
  const { verifyJobLive } = require('../server/verify');
  const server = http.createServer((req, res) => {
    if (req.url === '/shell') return res.end('<html><head><script>window.app=1</script></head><body><div id="root"></div></body></html>');
    if (req.url === '/wall') { res.statusCode = 429; return res.end('slow down'); }
    if (req.url.startsWith('/closed')) return res.end(`<p>${REAL_CLOSED[Number(req.url.slice(7)) || 0]}</p>${ADVERT}`);
    if (req.url === '/other') return res.end(`<h1>Senior Accountant</h1><p>${'Ledgers and tax. '.repeat(40)}</p>`);
    return res.end(ADVERT);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  connectToFixture(t, server);
  const base = 'http://jobs.example';
  const job = (p, extra = {}) => ({ title: 'Machine Learning Intern', url: `${base}${p}`, ...extra });
  try {
    assert.strictEqual((await verifyJobLive(job('/open'))).verdict, 'open');
    for (const i of [0, 1, 2]) assert.strictEqual((await verifyJobLive(job(`/closed${i}`))).verdict, 'closed', REAL_CLOSED[i]);
    const shell = await verifyJobLive(job('/shell'));
    assert.strictEqual(shell.verdict, 'unknown', 'an empty page shell (Naukri) is not "still up"');
    assert.strictEqual(shell.live, true, 'but it is kept');
    assert.strictEqual((await verifyJobLive(job('/wall'))).verdict, 'unknown');
    assert.strictEqual((await verifyJobLive(job('/other'))).verdict, 'unknown', "a page that isn't the advert proves nothing");
    assert.strictEqual((await verifyJobLive({ title: 'X', url: 'http://127.0.0.1:1/' })).verdict, 'unknown');
    // A better link from the source is the one checked.
    assert.strictEqual((await verifyJobLive(job('/wall', { checkUrl: `${base}/closed1` }))).verdict, 'closed');
    // If that link can't be read, the main one still gets its say.
    assert.strictEqual((await verifyJobLive(job('/closed1', { checkUrl: `${base}/wall` }))).verdict, 'closed');
    // The source's own end date: closed without fetching anything.
    const ended = await verifyJobLive({ title: 'X', url: 'http://127.0.0.1:1/', expiresAt: '2026-01-02T00:00:00Z' });
    assert.strictEqual(ended.verdict, 'closed');

    const { open, dropped, unsure } = await filterOpenJobs([
      job('/open', { id: 1 }), job('/shell', { id: 2 }), job('/closed0', { id: 3 }),
      { id: 4, title: 'X', url: 'http://127.0.0.1:1/', expiresAt: '2026-01-02T00:00:00Z', description: '' }
    ], { timeoutMs: 3000 });
    assert.deepStrictEqual(open.map(j => j.id), [1, 2]);
    assert.deepStrictEqual(dropped.map(d => d.job.id).sort(), [3, 4]);
    assert.deepStrictEqual(unsure.map(u => u.job.id), [2]);
  } finally { server.close(); }
});

test('LinkedIn job links map to its lighter public job page', () => {
  const { linkedInGuestUrl } = require('../server/verify');
  assert.strictEqual(linkedInGuestUrl('https://in.linkedin.com/jobs/view/ai-engineer-%C2%B7-intern-at-ren-ai-4433241092'),
    'https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/4433241092');
  assert.strictEqual(linkedInGuestUrl('https://www.linkedin.com/jobs/view/4498937483/?trk=x'),
    'https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/4498937483');
  assert.strictEqual(linkedInGuestUrl('https://www.naukri.com/job-listings-x-1234567'), null);
});

test('JSearch: its end date and the company\'s own link are kept', () => {
  const { toJob } = require('../server/sources/jsearch');
  const j = toJob({ job_id: 'z', job_title: 'AI Intern', employer_name: 'Acme',
    job_apply_link: 'https://in.linkedin.com/jobs/view/4433241092', job_apply_is_direct: false,
    job_offer_expiration_datetime_utc: '2026-12-31T00:00:00.000Z',
    apply_options: [{ publisher: 'LinkedIn', apply_link: 'https://in.linkedin.com/jobs/view/4433241092', is_direct: false },
      { publisher: 'Acme Careers', apply_link: 'https://careers.acme.com/jobs/42', is_direct: true }] });
  assert.strictEqual(j.expiresAt, '2026-12-31T00:00:00.000Z');
  assert.strictEqual(j.checkUrl, 'https://careers.acme.com/jobs/42');
  assert.strictEqual(j.url, 'https://in.linkedin.com/jobs/view/4433241092', 'the apply link is unchanged');
  const direct = toJob({ job_id: 'y', job_apply_link: 'https://careers.acme.com/1', job_apply_is_direct: true });
  assert.strictEqual(direct.checkUrl, undefined);
  assert.strictEqual(direct.expiresAt, undefined);
});

test('opening a job re-checks it: closed ones move to Closed, unsure ones are marked', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/closed') return res.end(`<p>${REAL_CLOSED[0]}</p>${ADVERT}`);
    if (req.url === '/shell') return res.end('<div id="root"></div>');
    return res.end(ADVERT);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  connectToFixture(t, server);
  const base = 'http://jobs.example';
  try {
    const db = require('../server/db');
    const batch = require('../server/batch');
    const d = db.load();
    d.applications = [
      { id: 'r1', title: 'Machine Learning Intern', company: 'X', status: 'action', tailored: {}, url: `${base}/closed` },
      { id: 'r2', title: 'Machine Learning Intern', company: 'Y', status: 'discovered', url: `${base}/shell` },
      { id: 'r3', title: 'Machine Learning Intern', company: 'Z', status: 'applied', appliedAt: Date.now(), url: `${base}/closed` }
    ];
    db.save();
    const a = await batch.recheckOne('r1');
    assert.strictEqual(a.status, 'closed', 'a written-but-not-applied job is checked too');
    assert.ok(a.closedReason);
    const b = await batch.recheckOne('r2');
    assert.strictEqual(b.status, 'discovered');
    assert.strictEqual(b.openCheck.verdict, 'unknown');
    const c = await batch.recheckOne('r3');
    assert.strictEqual(c.status, 'applied', 'applied jobs are left alone');
  } finally { server.close(); }
});
