// Run: node extension/test/extension.test.mjs <path-to-jsdom-package-dir>
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(here, '..');
const require = createRequire(path.resolve(process.argv[2] || '.', 'package.json'));
const { JSDOM } = require('jsdom');
const read = (name) => fs.readFileSync(path.join(extDir, name), 'utf8');

// ---------- in-memory Supabase REST ----------
const db = { modules: [], questions: [] };
let idCounter = 0;
const parseFilters = (query) => Object.fromEntries(new URLSearchParams(query));

async function fakeFetch(url, init = {}) {
  const u = new URL(url);
  const table = u.pathname.split('/').pop();
  const filters = parseFilters(u.search);
  const method = init.method || 'GET';
  const body = init.body ? JSON.parse(init.body) : null;
  const json = (data, status = 200) => ({ ok: true, status, text: async () => JSON.stringify(data) });

  if (method === 'POST') {
    const rows = (Array.isArray(body) ? body : [body]).map((row) => ({ id: `id${++idCounter}`, image_path: null, ...row }));
    db[table].push(...rows);
    // Real PostgREST returns an empty body unless Prefer: return=representation is sent.
    if (!String(init.headers?.Prefer || '').includes('return=representation')) {
      return { ok: true, status: 201, text: async () => '' };
    }
    return json(rows, 201);
  }
  if (method === 'PATCH') {
    const id = filters.id.replace('eq.', '');
    Object.assign(db[table].find((r) => r.id === id), body);
    return { ok: true, status: 204, text: async () => '' };
  }
  let rows = db[table];
  if (filters.name) rows = rows.filter((r) => r.name.toLowerCase() === decodeURIComponent(filters.name.replace('ilike.', '')).toLowerCase());
  if (filters.module_id) rows = rows.filter((r) => r.module_id === filters.module_id.replace('eq.', ''));
  if (filters.image_hash) {
    const list = filters.image_hash.replace(/^in\.\(|\)$/g, '').split(',');
    rows = rows.filter((r) => list.includes(r.image_hash));
  }
  return json(rows);
}

// ---------- load shared.js ----------
const sandbox = {
  chrome: { storage: { local: { get: async () => ({ supabaseUrl: 'https://x.supabase.co', anonKey: 'k' }) } } },
  fetch: fakeFetch, crypto: globalThis.crypto, TextEncoder, URL, AbortSignal, console,
};
vm.createContext(sandbox);
vm.runInContext(`${read('shared.js')}; globalThis.KCQ = KCQ;`, sandbox);
const { KCQ } = sandbox;

const options = ['a, c, e', 'c, d, e', 'c, b, d', 'a, b, c'];
const Q = 'A company is struggling to retain employees. Why might this occur? a. neglects b. innovation';
let passed = 0;
const test = async (name, fn) => { await fn(); passed += 1; console.log(`ok - ${name}`); };

await test('first save with 0/1 records a wrong pick, no answer', async () => {
  const r = await KCQ.saveQuestions('Intro Business', [{ question: Q, options, picked: ['c, d, e'], score: 'wrong' }]);
  assert.deepEqual([r.added, r.updated], [1, 0]);
  assert.equal(db.questions[0].answer, '');
  assert.equal(db.questions[0].status, 'incorrect');
});

await test('same question saved again updates, not duplicates; 1/1 sets the answer', async () => {
  const r = await KCQ.saveQuestions('intro business', [{ question: Q, options: [...options].reverse(), picked: ['a, c, e'], score: 'correct' }]);
  assert.deepEqual([r.added, r.updated], [0, 1]);
  assert.equal(db.questions.length, 1);
  assert.equal(db.modules.length, 1);
  assert.equal(db.questions[0].answer, 'a, c, e');
  assert.equal(db.questions[0].status, 'correct');
});

await test('three wrong picks eliminate to the fourth option', async () => {
  const q2 = 'Which one is right here?';
  for (const pick of ['c, d, e', 'c, b, d', 'a, b, c']) {
    await KCQ.saveQuestions('Intro Business', [{ question: q2, options, picked: [pick], score: 'wrong' }]);
  }
  assert.equal(db.questions.find((r) => r.question === q2).answer, 'a, c, e');
});

await test('repeated question in one save, or differing only in punctuation/case, is not duplicated', async () => {
  const q = 'Duplicate check: what is GDP?';
  const before = db.questions.length;
  await KCQ.saveQuestions('Intro Business', [
    { question: q, options, picked: ['c, d, e'], score: 'wrong' },
    { question: q.toUpperCase().replace('?', ' ?'), options, picked: ['a, c, e'], score: 'correct' },
  ]);
  assert.equal(db.questions.length, before + 1);
  await KCQ.saveQuestions('Intro Business', [{ question: q, options, picked: ['c, d, e'], score: 'wrong' }]);
  assert.equal(db.questions.length, before + 1);
  assert.equal(db.questions.find((r) => r.question.startsWith('Duplicate check')).answer, 'a, c, e');
});

await test('suggest gives a labelled best guess that excludes wrong picks, and nothing once confirmed', async () => {
  const row = { question: 'Which?', answer: '', options, wrong: ['c, d, e'] };
  const guess = KCQ.suggest(row);
  assert.ok(guess.option !== 'c, d, e');
  assert.equal(guess.remaining, 3);
  assert.equal(guess.option, 'a, c, e'); // shares the most letters with the other options
  assert.equal(KCQ.suggest({ ...row, answer: 'a, c, e' }), null);
});

await test('loadAll hides old image/OCR rows and search ranks answered first', async () => {
  db.questions.push({ id: 'old', module_id: db.modules[0].id, question: 'A company OCR junk RRR', answer: '', options: [], ocr_text: 'raw', image_path: 'x/y.png' });
  const rows = await KCQ.loadAll();
  assert.ok(!rows.some((r) => r.id === 'old'));
  const hits = KCQ.search(rows, 'a company is struggling');
  assert.equal(hits[0].answer, 'a, c, e');
});

// ---------- content.js on a Moodle-like review page ----------
const html = `<body><h1>Introduction to Business Management Jul26 Y1 S1</h1>
<div class="que multichoice"><div class="info"><div class="state">Correct</div><div class="grade">Mark 1.00 out of 1.00</div></div>
<div class="content"><div class="qtext"><p>A company is struggling. Why?</p><p><img src="org-chart.png" alt="organisation chart"></p><p>a. It neglects.</p></div>
<div class="answer">
<div class="r0"><input type="radio" checked><div class="d-flex"><span class="answernumber">A. </span><div class="flex-fill">a, c, e</div></div></div>
<div class="r1"><input type="radio"><div class="d-flex"><span class="answernumber">B. </span><div class="flex-fill">c, d, e</div></div></div>
<div class="r0"><input type="radio"><div class="d-flex"><span class="answernumber">C. </span><div class="flex-fill">c, b, d</div></div></div>
<div class="r1"><input type="radio"><div class="d-flex"><span class="answernumber">D. </span><div class="flex-fill">a, b, c</div></div></div>
</div></div></div>
<div class="que multichoice"><div class="info"><div class="state">Incorrect</div><div class="grade">Mark 0.00 out of 1.00</div></div>
<div class="qtext">Second question?</div>
<div class="answer"><div class="r0"><label><input type="radio"><span class="answernumber">a. </span>Yes</label></div>
<div class="r1"><label><input type="radio" checked><span class="answernumber">b. </span>No</label></div></div></div>
<div class="que shortanswer"><div class="qtext">Ignored</div></div></body>`;

const waitFor = async (find) => {
  for (let attempt = 0; attempt < 80; attempt++) {
    const result = find();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Expected auto-save status did not appear');
};

function mockReview(markup, url = 'https://moodle.test/mod/quiz/review.php?attempt=1', { fetchReview, save = KCQ.saveQuestions } = {}) {
  const dom = new JSDOM(markup, { url, runScripts: 'outside-only' });
  const sent = [];
  dom.window.chrome = { runtime: { sendMessage: (msg, callback) => {
    const payload = JSON.parse(JSON.stringify(msg));
    sent.push(payload);
    save(payload.moduleName, payload.items).then(
      result => callback({ ok: true, ...result }),
      error => callback({ ok: false, error: error.message, code: error.code })
    );
  } } };
  dom.window.prompt = () => { throw new Error('Automatic save must not prompt for a known module'); };
  dom.window.fetch = fetchReview;
  dom.window.eval(`${read('shared.js')}\n${read('content.js')}`);
  return { dom, sent, status: () => dom.window.document.querySelector('[role="status"]')?.textContent || '' };
}

await test('completed review saves picks and grades without a click', async () => {
  const review = mockReview(html);
  try {
    await waitFor(() => review.status().includes('2 new'));
    assert.equal(review.sent.length, 1);
    const { moduleName, items } = review.sent[0];
    assert.equal(moduleName, 'Introduction to Business Management Jul26 Y1 S1');
    assert.equal(items.length, 2);
    assert.deepEqual(items[0].options, ['a, c, e', 'c, d, e', 'c, b, d', 'a, b, c']);
    assert.match(items[0].question, /A company is struggling\. Why\?\s*a\. It neglects/);
    assert.doesNotMatch(items[0].question, /organisation chart/);
    assert.deepEqual([items[0].picked, items[0].score], [['a, c, e'], 'correct']);
    assert.deepEqual([items[1].options, items[1].picked, items[1].score], [['Yes', 'No'], ['No'], 'wrong']);
  } finally { review.dom.window.close(); }
});

const course = '<nav id="page-navbar"><a href="/course/view.php?id=20">Business Communication</a></nav><h1>Case study 1</h1>';
const quizQuestion = (i) => `<div class="que multichoice">
  <div class="grade">Mark ${i === 10 ? '0' : '1'} out of 1</div>
  <div class="qtext">Business Communication question ${i}?</div>
  <div class="answer"><div><label><input type="radio" ${i === 10 ? '' : 'checked'}>Yes</label></div><div><label><input type="radio" ${i === 10 ? 'checked' : ''}>No</label></div></div>
  ${i === 10 ? '<div class="rightanswer">The correct answer is: Yes</div>' : ''}</div>`;
const fullQuiz = course + Array.from({length: 10}, (_, i) => quizQuestion(i + 1)).join('');

await test('paginated 10-question mock reviews all pages, reuses the module, and reports exact counts', async () => {
  const moduleName = 'Business Communication Jul26 Y1 S1';
  const seed = (i, picked, score) => ({ question: `Business Communication question ${i}?`, options: ['Yes','No'], picked: [picked], score });
  await KCQ.saveQuestions(moduleName, [seed(1,'Yes','correct'), seed(2,'No','wrong'), seed(3,'Yes','correct')]);
  let pages = 0;
  const firstPage = course + quizQuestion(1) + '<a href="review.php?attempt=22&showall=1">Show all questions on one page</a>';
  const review = mockReview(firstPage, 'https://moodle.test/mod/quiz/review.php?attempt=22', {
    fetchReview: async url => {
      assert.equal(url, 'https://moodle.test/mod/quiz/review.php?attempt=22&showall=1');
      pages++;
      return { ok: true, text: async () => fullQuiz };
    }
  });
  try {
    await waitFor(() => review.status().includes('7 new, 1 updated, 2 already up to date'));
    assert.equal(pages,1);
    assert.equal(review.sent[0].items.length,10);
    const module = db.modules.find(m => m.name === moduleName);
    assert.equal(db.modules.filter(m => m.name.startsWith('Business Communication')).length,1);
    const records = db.questions.filter(q => q.module_id === module.id);
    assert.equal(records.length,10);
    const corrected = records.find(q => q.question.endsWith('10?'));
    assert.equal(corrected.answer,'Yes');
    assert.deepEqual(JSON.parse(corrected.ocr_text).wrong,['No']);
  } finally { review.dom.window.close(); }

  const repeat = mockReview(fullQuiz, 'https://moodle.test/mod/quiz/review.php?attempt=22&showall=1');
  try {
    await waitFor(() => repeat.status().includes('0 new, 0 updated, 10 already up to date'));
    assert.equal(repeat.sent.length,1);
  } finally { repeat.dom.window.close(); }
});

await test('an active attempt or ambiguous module never silently uploads to the wrong place', async () => {
  const active = mockReview(fullQuiz, 'https://moodle.test/mod/quiz/attempt.php?attempt=22');
  const unfinished = mockReview('<table class="quizreviewsummary"><tr><th>State</th><td>In progress</td></tr></table>'+fullQuiz);
  try {
    assert.equal(active.sent.length,0);
    assert.equal(unfinished.sent.length,0);
  } finally { active.dom.window.close(); unfinished.dom.window.close(); }

  db.modules.push({id:'bc-jan',name:'Business Communication Jan26 Y1 S2'});
  const review = mockReview(fullQuiz);
  try {
    const before = db.questions.length;
    await waitFor(() => review.status().includes('Choose the full module name'));
    assert.equal(review.dom.window.document.querySelector('button').textContent,'Choose module');
    assert.equal(db.questions.length,before);
  } finally { review.dom.window.close(); }
});

await test('inference, verification and conflicting reviews retain distinct evidence', async () => {
  const question = 'Which one is right here?';
  const row = async () => (await KCQ.loadAll()).find(r => r.question === question);
  assert.equal((await row()).trust, 'Inferred');
  assert.equal(db.questions.find(r => r.question === question).status, 'unreviewed');
  for (const [answer, trust] of [['a, c, e', 'Verified'], ['c, d, e', 'Disputed']]) {
    await KCQ.saveQuestions('Intro Business', [{ question, options, picked: [answer], score: 'correct' }]);
    assert.equal((await row()).trust, trust);
  }
  assert.equal((await row()).confirmed.length, 2);
  assert.equal((await row()).answer, '');
  assert.equal(KCQ.suggest(await row()), null);
});

console.log(`\n${passed} tests passed`);
