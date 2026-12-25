// Runs on Moodle quiz review pages: reads each multiple-choice question and sends it to KCQ Cloud.
const textOf = (el) => (el?.textContent || '').replace(/\s+/g, ' ').trim();

// Diagrams are ignored; only the visible stem text around them is saved and matched.
function questionText(el) {
  if (!el) return '';
  const clone = el.cloneNode(true);
  clone.querySelectorAll('img, object, svg, canvas, video').forEach((node) => node.replaceWith(' '));
  return textOf(clone);
}

function parseOption(el) {
  const input = el.querySelector('input[type=radio], input[type=checkbox]');
  const label = (el.querySelector('label') || el).cloneNode(true);
  label.querySelectorAll('.answernumber, input').forEach((node) => node.remove());
  return { text: textOf(label).replace(/^[a-z]\.\s+/i, ''), checked: Boolean(input?.checked) };
}

function parseScore(que) {
  const grade = textOf(que.querySelector('.grade')).match(/([\d.,]+)\s*out of\s*([\d.,]+)/i);
  if (grade) {
    const got = parseFloat(grade[1].replace(',', '.'));
    const max = parseFloat(grade[2].replace(',', '.'));
    if (max > 0) return got >= max ? 'correct' : got === 0 ? 'wrong' : 'partial';
  }
  const state = textOf(que.querySelector('.state')).toLowerCase();
  if (state === 'correct') return 'correct';
  if (state === 'incorrect') return 'wrong';
  return null;
}

function parseQuestions(doc) {
  return [...doc.querySelectorAll('.que.multichoice')].map((que) => {
    const question = questionText(que.querySelector('.qtext'));
    const options = [...que.querySelectorAll('.answer > div')].map(parseOption).filter((o) => o.text);
    if (!question || options.length < 2) return null;
    const answerText = textOf(que.querySelector('.rightanswer')).match(/^The correct answer is\s*:\s*(.+)$/i)?.[1];
    const correctAnswer = answerText ? options.find(o => o.text.toLowerCase() === answerText.toLowerCase())?.text : undefined;
    return {
      question,
      options: options.map((o) => o.text),
      picked: options.filter((o) => o.checked).map((o) => o.text),
      score: parseScore(que),
      correctAnswer,
    };
  }).filter(Boolean);
}

function detectCourseName() {
  const links = [...document.querySelectorAll('#page-navbar a[href*="/course/view.php"], .breadcrumb a[href*="/course/view.php"], #page-header a[href*="/course/view.php"]')];
  const courses = [...new Set(links.map(textOf).filter(Boolean))];
  if (courses.length === 1) return courses[0];
  const heading = textOf(document.querySelector('.page-header-headings h1, #page-header h1, h1'));
  return /\b(?:Jan|Jul)\d{2}\s+Y\d+\s+S\d+$/i.test(heading) ? heading : '';
}

function reviewPages(doc, current) {
  return [...doc.querySelectorAll('a[href]')].map(link => {
    try { return new URL(link.getAttribute('href'), current); } catch { return null; }
  }).filter(url => url && url.origin === current.origin && url.pathname === current.pathname &&
    url.searchParams.get('attempt') === current.searchParams.get('attempt') &&
    (url.searchParams.get('showall') === '1' || url.searchParams.has('page')));
}

async function getReview() {
  const current = new URL(location.href);
  const pages = reviewPages(document, current);
  const paged = current.searchParams.get('showall') !== '1' && pages.some(url =>
    url.searchParams.get('showall') === '1' ||
    (url.searchParams.get('page') || '0') !== (current.searchParams.get('page') || '0'));
  if (!paged) return document;

  const full = pages.find(url => url.searchParams.get('showall') === '1') || new URL(current);
  full.searchParams.delete('page');
  full.searchParams.set('showall', '1');
  const response = await fetch(full.href, { credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('The full Moodle review could not be loaded.');
  const review = new DOMParser().parseFromString(await response.text(), 'text/html');
  const count = review.querySelectorAll('.que').length;
  const visibleCount = document.querySelectorAll('.que').length;
  const expected = document.querySelectorAll('#mod_quiz_navblock .qnbutton, .qn_buttons .qnbutton').length;
  if (count <= visibleCount || (expected && count < expected)) {
    throw new Error('Moodle did not return the full review. Open “Show all questions on one page” and retry.');
  }
  return review;
}

function reviewIsFinished() {
  return ![...document.querySelectorAll('.quizreviewsummary tr')].some(row => {
    const label = textOf(row.querySelector('th')).toLowerCase();
    const state = textOf(row.querySelector('td')).toLowerCase();
    return label === 'state' && /^(in progress|overdue|never submitted|not finished)$/.test(state);
  });
}

function autoSaveReview() {
  const current = new URL(location.href);
  if (!current.searchParams.get('attempt') || !reviewIsFinished()) return;
  if (!document.querySelector('.que.multichoice')) {
    if (!reviewPages(document, current).some(url => url.href !== current.href)) return;
  }
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:99999;max-width:min(380px,calc(100vw - 80px));font:14px system-ui,sans-serif';
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  status.style.cssText = 'background:#111827;color:#fff;padding:10px 12px;border-radius:8px;box-shadow:0 3px 12px #0004';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.style.cssText = 'margin-top:6px;background:#fff;color:#111827;padding:6px 10px;border:1px solid #9ca3af;border-radius:6px;cursor:pointer';
  retry.hidden = true;
  host.append(status, retry);
  document.body.append(host);

  const moduleName = detectCourseName();
  let destination = moduleName;
  let running = false;
  let needsModule = !moduleName;
  let hide;

  async function save(name) {
    if (running) return;
    if (!name) {
      status.textContent = 'KCQ could not identify the Moodle module.';
      retry.textContent = 'Choose module';
      retry.hidden = false;
      return;
    }
    destination = name;
    running = true;
    retry.hidden = true;
    clearTimeout(hide);
    status.textContent = 'KCQ is saving the completed review…';
    try {
      const page = await getReview();
      const questions = parseQuestions(page);
      const items = questions.filter(item =>
        item.correctAnswer || (item.picked.length && ['correct', 'wrong'].includes(item.score)));
      if (!items.length) {
        status.textContent = 'No graded multiple-choice answers are visible to save.';
        hide = setTimeout(() => host.remove(), 6500);
        return;
      }
      const result = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ type: 'save', moduleName: name, items }, response => {
          const message = chrome.runtime.lastError?.message;
          if (message) reject(new Error(message));
          else if (!response?.ok) {
            needsModule = response?.code === 'ambiguous_module';
            reject(new Error(response?.error || 'No response from KCQ.'));
          } else resolve(response);
        });
      });
      status.textContent = 'KCQ saved ' + items.length + ' reviewed ' + (items.length === 1 ? 'question' : 'questions') +
        ' to ' + result.moduleName + ' · ' + result.added + ' new, ' + result.updated + ' updated, ' +
        (result.unchanged || 0) + ' already up to date.';
      hide = setTimeout(() => host.remove(), 7500);
    } catch (error) {
      status.textContent = 'KCQ could not save this review. ' + error.message;
      retry.textContent = needsModule ? 'Choose module' : 'Retry';
      retry.hidden = false;
    } finally {
      running = false;
    }
  }

  retry.addEventListener('click', () => {
    const name = needsModule ? window.prompt('Enter the full KCQ module name.', destination)?.trim() : destination;
    if (name) save(name);
  });
  save(moduleName);
}


function addLookupBubble() {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;text-align:right';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      * { box-sizing: border-box; font: 14px system-ui, sans-serif; }
      .toggle { background: #166534; color: #fff; border: 0; border-radius: 999px; padding: 10px 14px; cursor: pointer; }
      .panel { display: none; text-align: left; width: 340px; max-height: 70vh; overflow: auto; background: #fff; color: #1f2937; border: 1px solid #d1d5db; border-radius: 10px; padding: 10px; box-shadow: 0 8px 24px rgba(0,0,0,.2); margin-bottom: 8px; }
      .panel.open { display: block; }
      input { width: 100%; padding: 8px; border: 1px solid #d1d5db; border-radius: 6px; }
      .card { border: 1px solid #e5e7eb; border-radius: 8px; padding: 8px; margin-top: 8px; }
      small, .muted { color: #6b7280; }
      .q { margin: 4px 0; font-weight: 600; }
      .a { margin: 4px 0; color: #166534; font-size: 16px; font-weight: 700; }
      .u { margin: 4px 0; color: #b45309; }
      .g { margin: 4px 0; color: #1d4ed8; font-weight: 600; }
    </style>
    <div class="panel"><input placeholder="First words of the question..."><div class="status muted"></div><div class="results"></div></div>
    <button class="toggle" title="Alt+K">KCQ</button>`;
  document.body.append(host);

  const panel = root.querySelector('.panel');
  const input = root.querySelector('input');
  const statusEl = root.querySelector('.status');
  const resultsEl = root.querySelector('.results');
  let rows = null;

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = text;
    return node;
  };

  const render = () => {
    resultsEl.replaceChildren();
    if (!rows) return;
    const found = KCQ.search(rows, input.value);
    if (input.value.trim().length >= 2 && !found.length) resultsEl.append(el('p', 'muted', 'No match.'));
    found.forEach((row) => {
      const card = el('div', 'card', '');
      card.append(el('small', '', row.moduleName), el('p', 'q', row.question));
      card.append(el('small', '', row.trust));
      card.append(row.trust === 'Disputed' ? el('p', 'u', 'Conflicting reviews: ' + row.confirmed.join(' / ') + ' · marked wrong: ' + row.wrong.join(' / ')) : row.answer
        ? el('p', 'a', `Answer: ${row.answer}`)
        : el('p', 'u', `Answer not confirmed${row.wrong.length ? ` — wrong: ${row.wrong.join(' / ')}` : ''}`));
      const guess = KCQ.suggest(row);
      if (guess && row.wrong.length) {
        const how = guess.remaining === 1 ? 'only option left after eliminating wrong picks' : `most likely of ${guess.remaining} left after eliminating wrong picks`;
        card.append(el('p', 'g', `Inferred: ${guess.option} (${how})`));
      }
      resultsEl.append(card);
    });
  };

  const load = () => {
    statusEl.textContent = 'Loading...';
    chrome.runtime.sendMessage({ type: 'load' }, (response) => {
      if (!response?.ok) { statusEl.textContent = response?.error || chrome.runtime.lastError?.message || 'Could not load.'; return; }
      rows = response.rows;
      statusEl.textContent = `${rows.length} questions loaded.`;
      render();
    });
  };

  const toggle = () => {
    panel.classList.toggle('open');
    if (!panel.classList.contains('open')) return;
    const selected = String(getSelection()).trim();
    if (selected) input.value = selected.slice(0, 200);
    if (!rows) load(); else render();
    input.focus();
  };

  root.querySelector('.toggle').addEventListener('click', toggle);
  input.addEventListener('input', render);
  document.addEventListener('keydown', (event) => {
    if (event.altKey && event.key.toLowerCase() === 'k') { event.preventDefault(); toggle(); }
  });
}

if (location.pathname.endsWith('/mod/quiz/review.php')) autoSaveReview();
addLookupBubble();
