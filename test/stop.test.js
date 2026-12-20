// Stop: a running "write applications" step finishes the one in hand and
// stops; the rest stay untouched, and a later run is not affected.
// Throwaway data folder, the AI writer stubbed: no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.JOBPILOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jobpilot-stop-'));
process.env.GROQ_API_KEY = '';
process.env.OPENAI_API_KEY = '';
process.env.ANTHROPIC_API_KEY = '';

const db = require('../server/db');
const jobs = require('../server/jobs');
const searchSources = jobs.searchJobs;
jobs.searchJobs = async () => ({
  source: 'Sample',
  jobs: ['found1', 'found2', 'found3'].map(id => ({ id, title: 'Engineer', company: id, description: '' }))
});
const llm = require('../server/llm');
llm.tailorApplication = async () => {
  await new Promise(r => setTimeout(r, 40)); // the AI is slow; that's why Stop matters
  return { cv: 'CV', email_subject: 'Hi', email_body: 'Hello' };
};
const runs = require('../server/runs');
const batch = require('../server/batch');

test('Stop ends a running write after the one in hand, and a later run is unaffected', async () => {
  const d = db.load();
  d.profile = { name: 'Test', skills: ['Python'], years_experience: 0 };
  d.applications = Array.from({ length: 6 }, (_, i) => ({
    id: `j${i}`, title: `Job ${i}`, company: `Co ${i}`, status: 'discovered', matchScore: 80, description: ''
  }));
  db.save();

  const running = batch.generateAll();
  await new Promise(r => setTimeout(r, 60)); // first one done, second in hand
  runs.requestStop();
  const r = await running;
  assert.strictEqual(r.stopped, true);
  assert.ok(r.done >= 1 && r.done < 6, `stopped part-way (wrote ${r.done})`);
  const untouched = db.load().applications.filter(a => a.status === 'discovered' && !a.tailored).length;
  assert.strictEqual(untouched, 6 - r.done, 'the rest are untouched');

  const again = await batch.generateAll();
  assert.strictEqual(again.stopped, false);
  assert.strictEqual(again.done, untouched, 'a run started after Stop writes the rest');
});

test('a run started immediately after Stop has a fresh token', () => {
  const previous = runs.stopToken();
  runs.requestStop();
  assert.strictEqual(runs.stoppedSince(previous), true);
  assert.strictEqual(runs.stoppedSince(runs.stopToken()), false);
});

test('Stop during sending reports the unsent jobs and leaves them ready', async t => {
  const email = require('../server/email');
  t.mock.method(email, 'isConfigured', () => false);
  const send = t.mock.method(email, 'sendEmail', async () => {
    runs.requestStop();
    return { simulated: true };
  });
  const d = db.load();
  d.settings.sendingMode = 'jobpilot';
  d.applications = ['first', 'second'].map(id => ({
    id, status: 'ready', recipientEmail: 'test@example.com',
    tailored: { cv: 'CV', email_subject: 'Hi', email_body: 'Hello' }
  }));
  db.save();

  const result = await batch.sendAll({ skipInsights: true });
  assert.strictEqual(result.stopped, true);
  assert.strictEqual(result.total, 2);
  assert.strictEqual(result.simulated, 1);
  assert.strictEqual(send.mock.callCount(), 1);
  assert.deepStrictEqual(d.applications.map(a => a.status), ['applied', 'ready']);
});

test('Stop during the last search reports cancellation and does not add unfinished matches', async t => {
  const d = db.load();
  d.profile = { name: 'Test', title: 'Engineer', skills: [] };
  d.applications = [];
  db.save();

  const score = t.mock.method(llm, 'scoreJobs', async (profile, found, { shouldStop }) => {
    runs.requestStop();
    assert.strictEqual(shouldStop(), true);
    return Object.fromEntries(found.map(job => [job.id, { score: 80, reasons: [] }]));
  });
  const result = await batch.fetchBatch(3);
  assert.strictEqual(score.mock.callCount(), 1);
  assert.strictEqual(result.stopped, true);
  assert.strictEqual(result.added, 0);
  assert.deepStrictEqual(d.applications, []);
});

test('Stop during a source search does not start later sources', async t => {
  const adzuna = require('../server/sources/adzuna');
  t.mock.method(adzuna, 'isConfigured', () => true);
  const adzunaSearch = t.mock.method(adzuna, 'searchAdzuna', async () => {
    runs.requestStop();
    return [];
  });
  const fetch = t.mock.method(global, 'fetch', async () => {
    throw new Error('The next source should not run');
  });
  const token = runs.stopToken();
  db.load().settings = { sources: { remotive: true }, jobLocations: ['Bengaluru'] };
  await searchSources('Engineer', 3, { shouldStop: () => runs.stoppedSince(token) });
  assert.strictEqual(adzunaSearch.mock.callCount(), 1);
  assert.strictEqual(fetch.mock.callCount(), 0);
});
