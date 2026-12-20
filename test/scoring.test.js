// Job scoring: seniority guard and re-scoring. No server and no AI calls.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Before any require of server code: db.js picks its folder when it loads, and
// without this the tests would read and write the person's real data.
process.env.JOBPILOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jobpilot-scoring-'));

process.env.GROQ_API_KEY = '';
process.env.OPENAI_API_KEY = '';
process.env.ANTHROPIC_API_KEY = '';

const { scoringHelpers: H } = require('../server/llm');

const blurb = 'About us. '.repeat(300); // ~3000 chars of company intro first

test('requiredYears reads years tied to experience, ignores other numbers', () => {
  assert.strictEqual(H.requiredYears('Have 5+ years of experience in professional software engineering'), 5);
  assert.strictEqual(H.requiredYears('Minimum 3 years in backend roles'), 3);
  assert.strictEqual(H.requiredYears('2-4 years of relevant experience; 6+ yrs experience preferred'), 2);
  assert.strictEqual(H.requiredYears('We were founded 10 years ago and serve 5 years of data'), null);
  assert.strictEqual(H.requiredYears('No experience needed'), null);
  assert.strictEqual(H.requiredYears('Our team brings 12 years of experience building software.'), null);
  assert.strictEqual(H.requiredYears('We have at least 12 years of experience as a company.'), null);
  assert.strictEqual(H.requiredYears('You must have 5+ years of backend experience.'), 5);
  assert.strictEqual(H.requiredYears('Must have 5 years’ experience.'), 5);
  assert.strictEqual(H.requiredYears('Required: a minimum of 4 years.'), 4);
});

test('scoringDescription keeps experience lines that sit past the head', () => {
  const text = `${blurb}\nYou must have 5+ years of professional software engineering experience.\nNice to have: pgvector.`;
  const out = H.scoringDescription(text);
  assert.ok(out.length < text.length + 200);
  assert.match(out, /5\+ years of professional software engineering experience/);
  assert.doesNotMatch(out, /pgvector/);
  assert.strictEqual(H.scoringDescription('short ad'), 'short ad');
});

test('a long advert does not change how later adverts are scored', () => {
  H.scoringDescription(`${blurb}\nThis unusually detailed final line has enough leading text to put the requirement late: 7 years of experience.`);
  const job = { title: 'Engineer', description: 'Must have 5 years of experience.' };
  const result = H.applySeniority({ years_experience: 0 }, job, { score: 90, reasons: [] });
  assert.strictEqual(result.score, 35);
});

test('applySeniority caps over-senior roles and boosts early-career ones for a fresher', () => {
  const fresher = { years_experience: 0 };
  const supabase = { title: 'Software Engineer AI Tooling', description: `${blurb} Have 5+ years of professional software engineering experience.` };
  assert.strictEqual(H.applySeniority(fresher, supabase, { score: 84, reasons: [] }).score, 35);

  const staff = { title: 'Staff Forward Deployed Engineer', description: 'agents and evals' };
  assert.strictEqual(H.applySeniority(fresher, staff, { score: 62, reasons: [] }).score, 35);

  const grad = { title: 'Graduate Software Engineer (2027 start)', description: 'For final-year students.' };
  assert.strictEqual(H.applySeniority(fresher, grad, { score: 51, reasons: [] }).score, 61);

  const seniorGrad = { title: 'Senior Graduate Programme Lead', description: '' };
  assert.notStrictEqual(H.applySeniority(fresher, seniorGrad, { score: 50, reasons: [] }).score, 35);
});

test('applySeniority leaves scores alone when the profile has no years figure', () => {
  const job = { title: 'Senior Engineer', description: '8+ years of experience' };
  assert.strictEqual(H.applySeniority({}, job, { score: 80, reasons: [] }).score, 80);
  assert.strictEqual(H.applySeniority({ years_experience: 9 }, job, { score: 80, reasons: [] }).score, 80);
});

test('hasWord matches whole words only', () => {
  assert.ok(!H.hasWord('we use mongodb and google', 'go'));
  assert.ok(H.hasWord('written in go and rust', 'go'));
  assert.ok(H.hasWord('modern c++ codebase', 'c++'));
  assert.ok(!H.hasWord('object storage', 'rag'));
});

test('writer scores reach jobs with long ids, and left-out jobs get the capped guess', () => {
  const { mapScores } = require('../server/llm').scoringHelpers;
  const profile = { years_experience: 0, skills: ['Python'] };
  const longId = 'jsearch-' + 'UWItR0c2ZVBmT183ZFVaZ0FBQUFBQT09OkVzd0JDb3dCUVVSRVlsZGxX'.repeat(3);
  const jobs = [
    { id: longId, title: 'AI Engineering Intern', description: 'Python, RAG.' },
    { id: 'b', title: 'Senior AI Engineer', description: 'Python.' },
    { id: 'c', title: 'AI Engineer', description: 'Python and LLMs.' }
  ];
  // The writer answers with the short ids it was given, and skips job 3.
  const map = mapScores(profile, jobs, { scores: [
    { id: '1', score: 90, reasons: ['Good fit'] },
    { id: 2, score: 80, reasons: ['Strong skills'] }
  ] });
  assert.strictEqual(map[longId].score >= 90, true);
  assert.ok(map.b.score <= 35, 'senior title capped for a fresher');
  assert.ok(map.c.score <= 54, 'left-out job gets the capped guess, not 50 by default');
  assert.match(map.c.reasons[0], /rough keyword guess/);
});

test('malformed writer entries fall back without overwriting a valid score', () => {
  const jobs = [
    { id: '__proto__', title: 'Engineer' },
    { id: 'b', title: 'Engineer' },
    { id: 'c', title: 'Senior Engineer' }
  ];
  const map = H.mapScores({ years_experience: 0 }, jobs, { scores: [
    null,
    { id: '1x', score: 95 },
    { id: '1', score: 70, reasons: ['Relevant skills'] },
    { id: 2, score: null },
    { id: 2, score: 101 },
    { id: 3, score: 90, reasons: { text: 'Invalid shape' } }
  ] });
  assert.deepStrictEqual(map.__proto__, { score: 70, reasons: ['Relevant skills'] });
  assert.match(map.b.reasons[0], /rough keyword guess/);
  assert.deepStrictEqual(map.c, { score: 35, reasons: ['Senior-level title; you are early in your career'] });
});

test('re-scoring replaces keyword guesses only, and keeps the guess when the writer fails', async () => {
  const db = require('../server/db');
  assert.strictEqual(db.DATA_DIR, process.env.JOBPILOT_DATA, 'never the real data folder');
  const llm = require('../server/llm');
  const batch = require('../server/batch');
  const profile = { years_experience: 0, skills: ['python'] };
  const guess = j => { const g = llm.scoringHelpers.keywordScore(profile, j); return { ...j, matchScore: g.score, matchReasons: g.reasons }; };
  const d = db.load();
  d.profile = profile;
  d.applications = [
    { id: 'real', title: 'Real', description: '', status: 'discovered', matchScore: 60, matchReasons: ['Python'] },
    guess({ id: 'good', title: 'AI role', description: 'python', status: 'discovered' }),
    guess({ id: 'poor', title: 'Sales role', description: '', status: 'discovered' }),
    guess({ id: 'missed', title: 'Other role', description: '', status: 'discovered' }),
    guess({ id: 'sent', title: 'Sent role', description: '', status: 'applied', appliedAt: 1 })
  ];
  db.save();
  const ids = d.applications.map(a => a.id);
  const realScore = llm.scoreJobs;
  try {
    // No writer: nothing may change.
    const before = JSON.stringify(db.load().applications);
    assert.deepStrictEqual(await batch.rescoreJobs(ids), { scored: 0, failed: 3 });
    assert.strictEqual(JSON.stringify(db.load().applications), before);

    let asked;
    llm.scoreJobs = async (p, jobs) => {
      asked = jobs.map(j => j.id);
      return llm.scoringHelpers.mapScores(p, jobs, { scores: [
        { id: '1', score: 82, reasons: ['Python match'] }, { id: '2', score: 12, reasons: ['Not your field'] }] });
    };
    assert.deepStrictEqual(await batch.rescoreJobs(ids), { scored: 2, failed: 1 });
    assert.deepStrictEqual(asked, ['good', 'poor', 'missed'], 'real scores and sent jobs are left alone');
  } finally { llm.scoreJobs = realScore; }
  const apps = db.load().applications;
  const by = Object.fromEntries(apps.map(a => [a.id, a]));
  assert.strictEqual(apps[0].id, 'good', 'best fit first');
  assert.strictEqual(by.good.matchScore, 82);
  assert.ok(!llm.isRoughGuess(by.good));
  assert.strictEqual(by.poor.matchScore, 12, 'a poor score keeps the job on the list');
  assert.ok(llm.isRoughGuess(by.missed));
  assert.strictEqual(by.real.matchScore, 60);
});

test('switching profile while re-scoring never puts one CV\'s scores on another\'s jobs', async () => {
  const db = require('../server/db');
  assert.strictEqual(db.DATA_DIR, process.env.JOBPILOT_DATA, 'never the real data folder');
  const llm = require('../server/llm');
  const batch = require('../server/batch');
  const guess = () => ({ id: 'same', title: 'AI role', status: 'discovered', matchScore: 40,
    matchReasons: llm.scoringHelpers.keywordScore({ skills: [] }, { title: 'AI role', description: '' }).reasons });
  const first = db.load();
  first.profile = { years_experience: 0, skills: ['python'] };
  first.applications = [guess()];
  db.save();
  const realScore = llm.scoreJobs;
  llm.scoreJobs = async () => {
    db.createProfile();
    db.load().applications = [guess()];
    db.save();
    return { same: { score: 90, reasons: ['Python match'] } };
  };
  try {
    await assert.rejects(batch.rescoreJobs(['same']), /profile changed/);
  } finally { llm.scoreJobs = realScore; }
  assert.strictEqual(db.load().applications[0].matchScore, 40);
});
