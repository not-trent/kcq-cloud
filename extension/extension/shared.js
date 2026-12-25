// Shared Supabase REST helpers; loaded by the background worker and the side panel.
const KCQ = (() => {
  const DEFAULTS = {
    supabaseUrl: 'https://ewcworrjwtjtmkekddbq.supabase.co',
    anonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImV3Y3dvcnJqd3RqdG1rZWtkZGJxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTAyNjA4NjcsImV4cCI6MjEwNTgzNjg2N30.pouenhxDfoL4vDCzJGJ2wUKstIMcDeFym1fNk4xDysg',
  };
  const norm = (text = '') => String(text).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  async function credentials() {
    const stored = await chrome.storage.local.get(['supabaseUrl', 'anonKey']);
    return {
      supabaseUrl: stored.supabaseUrl || DEFAULTS.supabaseUrl,
      anonKey: stored.anonKey || DEFAULTS.anonKey,
    };
  }

  async function api(path, { method = 'GET', body, headers = {} } = {}) {
    const { supabaseUrl, anonKey } = await credentials();
    if (!supabaseUrl || !anonKey) throw new Error('Open the extension options and enter your Supabase URL and anon key.');
    const response = await fetch(`${supabaseUrl.replace(/\/$/, '')}/rest/v1/${path}`, {
      method,
      headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Supabase ${response.status}: ${await response.text()}`);
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  async function hashQuestion(question) {
    const bytes = new TextEncoder().encode(norm(question));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Keep review evidence alongside the wrong picks in the existing JSON field.
  function evidence(row) {
    let data;
    try { data = JSON.parse(row?.ocr_text || '{}'); } catch { data = {}; }
    const strings = (values) => Array.isArray(values) ? values.filter((v) => typeof v === 'string') : [];
    const wrong = strings(data?.wrong);
    const confirmed = strings(data?.confirmed);
    const disputed = confirmed.length > 1 || confirmed.some((a) => wrong.some((w) => norm(w) === norm(a)));
    const trust = disputed ? 'Disputed'
      : confirmed.length && norm(confirmed[0]) === norm(row?.answer) ? 'Verified'
      : data?.inferred && row?.answer ? 'Inferred' : 'Unknown';
    return { wrong, confirmed, trust };
  }

  function merge(row, item) {
    const { wrong, confirmed, trust } = evidence(row);
    const picked = item.picked.join(' | ');
    const record = (list) => {
      if (picked && !list.some((v) => norm(v) === norm(picked))) list.push(picked);
    };
    if (item.score === 'correct') record(confirmed);
    if (item.score === 'wrong') record(wrong);

    const wrongKeys = new Set(wrong.map(norm));
    const remaining = item.options.filter((option) => !wrongKeys.has(norm(option)));
    const disputed = confirmed.length > 1 || confirmed.some((a) => wrongKeys.has(norm(a)));
    const inferred = !confirmed.length && wrong.length > 0 && remaining.length === 1 && item.options.length >= 2;
    const legacy = trust === 'Unknown' && row?.answer && !wrongKeys.has(norm(row.answer)) ? row.answer : '';
    return {
      question: row?.question || item.question,
      answer: disputed ? '' : confirmed[0] || (inferred ? remaining[0] : legacy),
      options: row?.options?.length ? row.options : item.options,
      status: disputed || inferred ? 'unreviewed' : confirmed.length ? 'correct' : wrong.length ? 'incorrect' : 'unreviewed',
      ocr_text: JSON.stringify({ wrong, confirmed, inferred }),
      uploaded_by: 'Moodle helper',
    };
  }

  function moduleLabel(row) {
    const scope = [row.qualification !== 'Unclassified' && row.qualification, row.academic_year].filter(Boolean).join(' ');
    return scope ? row.name + ' [' + scope + ']' : row.name;
  }

  async function findOrCreateModule(name) {
    if (name.endsWith(']')) {
      const modules = await api('modules?select=*');
      const match = modules.find(m => moduleLabel(m).toLowerCase() === name.toLowerCase());
      if (match) return match;
    }
    const found = await api(`modules?select=*&name=ilike.${encodeURIComponent(name.replace(/[%*]/g, ''))}`);
    if (found.length > 1) throw new Error('Choose a module by typing its full name: ' + found.map(moduleLabel).join(' or '));
    if (found.length) return found[0];
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'module';
    const [created] = await api('modules', { method: 'POST', body: { name, slug }, headers: { Prefer: 'return=representation' } });
    return created;
  }

  async function saveQuestions(moduleName, items) {
    const module = await findOrCreateModule(moduleName);
    const hashes = await Promise.all(items.map((item) => hashQuestion(item.question)));
    const existing = await api(`questions?select=id,answer,options,ocr_text,image_hash&module_id=eq.${module.id}&image_hash=in.(${hashes.join(',')})`);
    const byHash = new Map(existing.map((row) => [row.image_hash, row]));

    // Repeats inside one save collapse into a single row.
    const merged = new Map();
    items.forEach((item, i) => {
      merged.set(hashes[i], merge(merged.get(hashes[i]) || byHash.get(hashes[i]), item));
    });

    const inserts = [];
    const patches = [];
    merged.forEach((data, hash) => {
      const row = byHash.get(hash);
      if (row) {
        const { question, ...review } = data;
        patches.push(api(`questions?id=eq.${row.id}`, { method: 'PATCH', body: review }));
      }
      else inserts.push({ ...data, module_id: module.id, image_hash: hash });
    });
    await Promise.all(patches);
    const updated = patches.length;
    if (inserts.length) await api('questions', { method: 'POST', body: inserts });
    return { moduleName: module.name, added: inserts.length, updated };
  }

  async function loadAll() {
    const modules = await api('modules?select=*');
    const names = new Map(modules.map((m) => [m.id, moduleLabel(m)]));
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const page = await api('questions?select=id,module_id,question,answer,options,ocr_text,image_path&question=neq.', {
        headers: { Range: `${from}-${from + 999}`, 'Range-Unit': 'items' },
      });
      rows.push(...page);
      if (page.length < 1000) break;
    }
    // Rows with an image_path are old screenshot/OCR uploads with unreliable text.
    return rows
      .filter((row) => !row.image_path)
      .map((row) => ({ ...row, moduleName: names.get(row.module_id) || '', ...evidence(row) }));
  }

  function search(rows, query) {
    const queryKey = norm(query);
    if (queryKey.length < 2) return [];
    const tokens = queryKey.split(' ');
    const results = [];
    rows.forEach((row) => {
      const key = norm(row.question);
      let score = 0;
      if (key.startsWith(queryKey)) score = 100;
      else if (key.includes(queryKey)) score = 80;
      else {
        const keyTokens = new Set(key.split(' '));
        const hits = tokens.filter((token) => keyTokens.has(token)).length;
        if (hits / tokens.length >= 0.6) score = 60 * (hits / tokens.length);
      }
      if (score > 0) results.push({ score, row });
    });
    return results
      .sort((a, b) => Number(Boolean(b.row.answer)) - Number(Boolean(a.row.answer)) || b.score - a.score)
      .slice(0, 8)
      .map((r) => r.row);
  }

  // Best guess for unconfirmed questions: never stored, only shown. Rules out known-wrong picks first.
  function suggest(row) {
    if (row.trust === 'Disputed' || row.answer || !row.options?.length) return null;
    const wrongKeys = new Set((row.wrong || []).map(norm));
    const remaining = row.options.filter((option) => !wrongKeys.has(norm(option)));
    if (!remaining.length) return null;

    const comboSet = (option) => {
      const raw = String(option).toLowerCase();
      const roman = raw.match(/\b(viii|vii|iii|ii|iv|ix|vi|i|v|x)\b/g);
      if (roman?.length && /only|,|\band\b/.test(raw)) return new Set(roman);
      if (/^[a-z](\s*,\s*[a-z])*$/i.test(raw.trim())) return new Set(raw.match(/\b[a-z]\b/g) || []);
      return null;
    };
    const isCombo = row.options.every((option) => comboSet(option));
    const letters = (option) => comboSet(option) || new Set();
    const questionTokens = new Set(norm(row.question).split(' '));

    // Combination options: distractors are usually built around the true answer, so the most-shared one wins.
    const scoreOf = (option) => {
      if (isCombo) {
        const mine = letters(option);
        return row.options.filter((other) => other !== option)
          .reduce((sum, other) => sum + [...letters(other)].filter((l) => mine.has(l)).length, 0);
      }
      const tokens = norm(option).split(' ').filter(Boolean);
      return tokens.length ? tokens.filter((t) => questionTokens.has(t)).length / tokens.length : 0;
    };

    const best = remaining.map((option) => ({ option, score: scoreOf(option) })).sort((a, b) => b.score - a.score)[0];
    return { option: best.option, remaining: remaining.length };
  }

  // Shared guide library: PostgreSQL full-text search over indexed guide passages.
  let moduleCache = { rows: null, at: 0 };

  async function moduleIdFor(name) {
    const target = norm(name);
    if (!target) return null;
    if (!moduleCache.rows || Date.now() - moduleCache.at > 10 * 60 * 1000) {
      moduleCache = { rows: await api('modules?select=*'), at: Date.now() };
    }
    const exact = moduleCache.rows.filter(row => norm(moduleLabel(row)) === target || norm(row.name) === target);
    if (exact.length > 1) throw new Error('Multiple qualifications or years match this module. Select the full module name.');
    if (exact.length) return exact[0].id;
    // "End User Computing Jul26" should still find "End User Computing (15cr) Jul26 Y1 S1".
    const partial = moduleCache.rows
      .map((row) => ({ row, key: norm(row.name) }))
      .filter(({ key }) => key && (key.includes(target) || target.includes(key)))
      .sort((a, b) => Math.abs(a.key.length - target.length) - Math.abs(b.key.length - target.length));
    if (partial.length > 1) throw new Error('Ambiguous module. Choose a qualification and year.');
    return partial.length ? partial[0].row.id : null;
  }

  // Returns ranked passages; an empty array means no indexed guide matched.
  async function searchGuidePassages({ moduleName, moduleId, query, limit = 4 } = {}) {
    if (!query || !String(query).trim()) return [];
    const resolved = moduleId || (moduleName ? await moduleIdFor(moduleName) : null);
    const rows = await api('rpc/search_guide_chunks', {
      method: 'POST',
      body: {
        query_text: String(query).slice(0, 400),
        p_module_id: resolved,
        p_limit: Math.max(1, Math.min(limit, 10)),
        p_include_unassigned: true,
      },
    });
    return Array.isArray(rows) ? rows : [];
  }

  return { saveQuestions, loadAll, search, suggest, searchGuidePassages, moduleIdFor, DEFAULTS, credentials };
})();
