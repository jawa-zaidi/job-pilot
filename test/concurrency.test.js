// Two searches at once (the auto-search on start-up plus the Find jobs
// button) used to add the same openings twice. Runs against a throwaway data
// folder, with the job sources stubbed out: no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.JOBPILOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jobpilot-concurrency-'));
process.env.GROQ_API_KEY = '';
process.env.OPENAI_API_KEY = '';
process.env.ANTHROPIC_API_KEY = '';

const db = require('../server/db');
// The closed-advert check (when present) would fetch the made-up links; keep
// every job open so the test needs no network.
const verify = require('../server/verify');
verify.filterOpenJobs = async list => ({ open: list, dropped: [] });
const jobs = require('../server/jobs');

const sameJobs = () => [
  { id: 'a1', source: 'Test', title: 'AI Engineering Intern', company: 'Epifi', location: 'Bengaluru', url: 'https://example.com/a', description: 'Python and LLMs.', publishedAt: new Date().toISOString() },
  { id: 'b1', source: 'Test', title: 'AI Engineer', company: 'Ametek', location: 'Bengaluru', url: 'https://example.com/b', description: 'Python.', publishedAt: new Date().toISOString() }
];
jobs.searchJobs = async () => {
  await new Promise(r => setTimeout(r, 50)); // both searches are "in flight" together
  return { jobs: sameJobs(), source: 'Test', filtered: 0 };
};

// Scoring is the slow part in real use (about a minute per chunk with the
// Claude subscription), which is what leaves room for the two to overlap.
const llm = require('../server/llm');
llm.scoreJobs = async (profile, list) => {
  await new Promise(r => setTimeout(r, 100));
  return Object.fromEntries(list.map(j => [String(j.id), { score: 80, reasons: [] }]));
};

const { discover } = require('../server/discovery');

test('two searches at once add each job only once', async () => {
  const d = db.load();
  d.profile = { name: 'Test', skills: ['Python'], years_experience: 0 };
  d.applications = [];
  db.save();
  await Promise.all([discover('AI Engineer'), discover('AI Engineer')]);
  const titles = db.load().applications.map(a => `${a.company}|${a.title}`).sort();
  assert.deepStrictEqual(titles, ['Ametek|AI Engineer', 'Epifi|AI Engineering Intern']);
});

test('a queued search does not run against a newly selected profile', async () => {
  const search = discover('AI Engineer');
  db.createProfile();
  db.load().profile = { name: 'Other candidate' };
  await assert.rejects(search, /active profile changed/);
  assert.deepStrictEqual(db.load().applications, []);
});

test('switching profiles during a batch clears the original busy state', async t => {
  const { fetchBatch } = require('../server/batch');
  const original = db.listProfiles().find(profile => profile.active).id;
  db.load().profile = { name: 'Test', title: 'Engineer', skills: [] };
  let release;
  const entered = new Promise(resolve => {
    t.mock.method(llm, 'scoreJobs', () => new Promise(finish => {
      release = finish;
      resolve();
    }));
  });
  const search = fetchBatch(2);
  await entered;
  db.createProfile();
  release({});
  await assert.rejects(search, /active profile changed/);
  assert.strictEqual(db.load().currentRun, null);
  db.switchProfile(original);
  assert.strictEqual(db.load().currentRun.activeOp, null);
});

test('overlapping auto cycles share the send step and send each job once', async t => {
  const batch = require('../server/batch');
  const email = require('../server/email');
  t.mock.method(email, 'isConfigured', () => false);
  t.mock.method(require('../server/insights'), 'afterAutoRun', async () => {});
  let release;
  const sent = new Promise(resolve => {
    t.mock.method(email, 'sendEmail', () => {
      if (release) return Promise.resolve({ simulated: true });
      return new Promise(finish => {
        release = finish;
        resolve();
      });
    });
  });
  const d = db.load();
  d.settings = { sendingMode: 'jobpilot' };
  d.applications = [{
    id: 'ready', title: 'Engineer', company: 'Sample Co', status: 'ready',
    matchScore: 90, recipientEmail: 'sample@example.com',
    tailored: { cv: 'Sample CV', email_subject: 'Subject', email_body: 'Body' }
  }];
  db.save();

  const first = batch.runAutoCycle(1);
  await sent;
  const second = batch.runAutoCycle(1);
  release({ simulated: true });
  const results = await Promise.all([first, second]);
  assert.strictEqual(first, second);
  assert.strictEqual(email.sendEmail.mock.callCount(), 1);
  assert.strictEqual(results[0].sendResult.simulated, 1);
  const next = batch.runAutoCycle(1);
  assert.notStrictEqual(next, first);
  await next;
});
