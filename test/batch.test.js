// A batch takes minutes. A job you close meanwhile must stay closed, and must
// never be emailed. Throwaway data folder, writer and email stubbed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.JOBPILOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jobpilot-batch-'));
process.env.GROQ_API_KEY = ''; process.env.OPENAI_API_KEY = ''; process.env.ANTHROPIC_API_KEY = '';

const db = require('../server/db');
const llm = require('../server/llm');
const email = require('../server/email');
const verify = require('../server/verify');
const draft = { cv: 'CV', email_subject: 'Hi', email_body: 'Hello' };
let onCheck = () => {};
verify.verifyJobLive = async a => { onCheck(a); return { live: true, verdict: 'open', reason: 'up' }; };
const batch = require('../server/batch');

function seed(status, extra = {}) {
  const d = db.load();
  d.profile = { name: 'Test', skills: [], years_experience: 0 };
  d.settings = { ...d.settings, sendingMode: 'jobpilot' };
  d.applications = ['1', '2', '3'].map(id => ({ id, title: 'Job ' + id, company: 'C' + id, status, matchScore: 80,
    recipientEmail: `hr@c${id}.test`, followups: [], ...extra }));
  db.save();
  return d.applications;
}

test('a job closed while a batch is writing stays closed', async () => {
  const [one, two, three] = seed('discovered');
  const written = [];
  llm.tailorApplication = async (p, cv, a) => {
    written.push(a.id);
    if (a === one) { one.status = 'closed'; two.status = 'closed'; }
    return { ...draft };
  };
  const r = await batch.generateAll();
  assert.deepStrictEqual(written, ['1', '3'], 'nothing is written for a job already closed');
  assert.strictEqual(one.status, 'closed', 'closed while it was being written');
  assert.strictEqual(two.status, 'closed');
  assert.strictEqual(three.status, 'ready');
  assert.strictEqual(r.done, 1);
});

test('a job closed while a batch is sending is never emailed', async () => {
  const [one, two, three] = seed('ready', { tailored: draft });
  const sentTo = [];
  email.sendEmail = async m => { sentTo.push(m.to); return { simulated: true, to: m.to }; };
  onCheck = a => { if (a === one) { one.status = 'closed'; two.status = 'closed'; } };
  await batch.sendAll({ skipInsights: true });
  assert.deepStrictEqual(sentTo, ['hr@c3.test']);
  assert.strictEqual(one.status, 'closed');
  assert.strictEqual(two.status, 'closed');
  assert.strictEqual(three.status, 'applied');
});
