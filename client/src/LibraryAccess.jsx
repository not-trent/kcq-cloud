import { useEffect, useState } from 'react';
import { guideInfo, linkedIds, matchesLevel, moduleInfo, programmes, scopeLabel } from './lib/catalogue';
import FigureNotes from './FigureNotes';
import { supabase } from './lib/supabaseClient';

export function GuideLibrary({ moduleId, modules, scopeIds, level, programme, year, revision, onChange, onSelect }) {
  const [docs, setDocs] = useState([]);
  const [search, setSearch] = useState('');
  const [linkFilter, setLinkFilter] = useState('');
  const [page, setPage] = useState(1);
  const [draft, setDraft] = useState(null);
  const [reading, setReading] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    let query = supabase.from('guide_documents')
      .select('id,title,char_count,completeness,review_status,stated_module,stated_edition,figure_parent,guide_sources(module_id,module_assignment)')
      .order('title');
    query = query.eq('review_status', 'approved');
    query.then(({ data, error }) => {
      if (!active) return;
      if (error) setError(error.message);
      else setDocs(data);
    });
    return () => { active = false; };
  }, [moduleId, revision]);

  const moduleById = new Map(modules.map(module => [module.id, module]));
  const visible = docs.map(doc => ({
    ...doc, info: guideInfo(doc), links: linkedIds(doc).map(id => moduleById.get(id)).filter(Boolean)
  })).filter(doc => {
    const {info, links} = doc;
    if (moduleId && !links.some(module => module.id === moduleId)) return false;
    if (!moduleId && scopeIds && !links.some(module => scopeIds.includes(module.id))) {
      if (year || !matchesLevel(level, info.level) || (programme && !info.ids.includes(Number(programme)))) return false;
    }
    if (!moduleId && linkFilter && (linkFilter === 'linked') !== Boolean(links.length)) return false;
    const names = programmes.filter(p => info.ids.includes(p.id)).map(p => p.name);
    return [info.title, doc.title, info.school, info.programme, ...names, ...links.map(m => m.name)]
      .join(' ').toLowerCase().includes(search.trim().toLowerCase());
  }).sort((a,b) => a.info.title.localeCompare(b.info.title) || a.title.localeCompare(b.title));
  useEffect(() => { setPage(1); }, [level, programme, year]);

  async function run(message, action) {
    setBusy(message);
    setError('');
    setNotice('');
    try { await action(); }
    catch (err) { setError(err.message || 'Could not complete this action.'); }
    finally { setBusy(''); }
  }

  function inspect(event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    setDraft(null);
    setReading(null);
    run('Opening PDF…', async () => {
      const [{ inspectGuide }, worker] = await Promise.all([
        import('./lib/pdfGuide'), import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
      ]);
      setDraft(await inspectGuide(file, setBusy, worker.default));
    });
  }

  function save() {
    run('Saving text…', async () => {
      const { data, error } = await supabase.rpc('import_module_guide', {
        module: moduleId, figures: draft.notes.join('\n\n'), guide_title: draft.title.trim(), body: draft.body, partial: draft.empty.length > 0,
      });
      if (error) throw error;
      setDraft(null);
      setNotice(data === 'duplicate' ? 'Already in this module. The incoming copy and any draft notes were discarded.'
        : data === 'linked' ? 'This text already exists. Linked the existing guide to this module.'
        : 'Guide text saved and ready to search.');
      onChange();
    });
  }

  function read(doc) {
    if (reading?.id === doc.id) return setReading(null);
    run('Loading text…', async () => {
      const parts = [];
      for (let offset = 0; ; offset += 500) {
        const { data, error } = await supabase.from('guide_chunks').select('text,char_start,char_end')
          .eq('document_id', doc.id).order('chunk_index').range(offset, offset + 499);
        if (error) throw error;
        parts.push(...data);
        if (data.length < 500) break;
      }
      setReading({ id: doc.id, body: parts.map((p,i) => (i && parts[i-1].char_end !== p.char_start ? '\n\n' : '') + p.text).join('') });
    });
  }

  return <section className="guide-panel">
    <div className="guide-row"><h2>{moduleId ? 'Module guides' : 'Guide library'} · {visible.length}</h2>
      {moduleId && <label className="import-action">Import PDF
        <input className="sr-only" type="file" accept=".pdf,application/pdf" disabled={!!busy} onChange={inspect} />
      </label>}
    </div>
    <small>{moduleId ? 'Review your text before sharing. The PDF stays on your device. Duplicate text in this module is discarded along with any new notes.' : 'Choose a module to contribute a PDF.'}</small>
    {!moduleId && <div className="guide-filters">
      <label>Find a guide<input type="search" value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} placeholder="Module, programme or file name" /></label>
      <label>Module link<select value={linkFilter} onChange={e => { setLinkFilter(e.target.value); setPage(1); }}>
        <option value="">All guides</option><option value="linked">Linked to a module</option><option value="unlinked">Awaiting a module link</option>
      </select></label>
    </div>}
    {busy && <p role="status">{busy}</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {draft && <div className="guide-panel">
      <label>Guide title<input maxLength={200} value={draft.title} onChange={e => setDraft({...draft, title:e.target.value})} /></label>
      <strong>{draft.count} pages · {draft.body.length.toLocaleString()} characters</strong>
      {!!draft.empty.length && <p role="alert">No text on pages {draft.empty.join(', ')}. This will be marked partial. Run OCR first if those pages contain scans.</p>}
      <textarea aria-label="Extracted text" readOnly value={draft.body} />
      <FigureNotes draft={draft} onAdd={note => setDraft(prev => ({...prev,notes:[...prev.notes,note]}))} />
      {draft.notes.map((n,i) => <div key={i}>{n} <button className="import-action" onClick={() => setDraft({...draft,notes:draft.notes.filter((_,j)=>j!==i)})}>Remove draft note</button></div>)}
      <div className="guide-row">
        <button className="primary-button" disabled={!!busy || !draft.title.trim()} onClick={save}>Publish {draft.empty.length ? 'partial ' : ''}guide text</button>
        <button className="import-action" disabled={!!busy} onClick={() => setDraft(null)}>Cancel</button>
      </div>
    </div>}
    {visible.slice(0, page * 12).map(doc => <article className="guide-record" key={doc.id}>
      <div className="guide-row">
        <button className="guide-title" disabled={!!busy} onClick={() => read(doc)} aria-expanded={reading?.id === doc.id}>
          {doc.info.title}{doc.figure_parent && ' · Figure notes'}{doc.completeness === 'partial' && ' · Partial'}
        </button>
      </div>
      <small>{[doc.info.school, doc.info.level === 'Unclassified' ? '' : doc.info.level, doc.info.edition && 'Edition ' + doc.info.edition,
        doc.info.nqf && 'Module NQF ' + doc.info.nqf, doc.info.credits && doc.info.credits + ' module credits', doc.char_count?.toLocaleString() + ' characters'].filter(Boolean).join(' · ')}</small>
      {!moduleId && !doc.figure_parent && <div className="guide-module-links">
        {doc.links.length ? doc.links.map(module => <button type="button" className="import-action" key={module.id} onClick={() => onSelect(module.id)}>
          {moduleInfo(module).title} · {scopeLabel(module)}
        </button>) : <small>Awaiting a module link</small>}
      </div>}
      {(doc.info.ids.length > 0 || doc.info.programme || doc.info.title !== doc.title) && <details>
        <summary>Guide details</summary>
        <small>{doc.title}</small>
        {doc.info.programme && <p>{doc.info.programme}</p>}
        {doc.info.ids.length > 0 && <ul>{programmes.filter(p => doc.info.ids.includes(p.id)).map(p =>
          <li key={p.id}><a href={p.url} target="_blank" rel="noreferrer">{p.name}</a></li>)}</ul>}
      </details>}
      {reading?.id === doc.id && <><textarea aria-label={doc.title} readOnly value={reading.body} />
        <button className="import-action" onClick={() => {
          const link = document.createElement('a');
          link.href = URL.createObjectURL(new Blob(['# ', doc.title, '\n\n', reading.body], {type:'text/markdown;charset=utf-8'}));
          link.download = doc.title.replace(/[^\p{L}\p{N} -]/gu,'_') + '.md';
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 2000);
        }}>Download Markdown</button></>}
    </article>)}
    {!visible.length && !error && <p>{moduleId ? 'No guide text linked to this module yet.' : 'No guides match these filters.'}</p>}
    {visible.length > page * 12 && <button type="button" className="import-action" onClick={() => setPage(page + 1)}>Show more guides ({visible.length - page * 12} remaining)</button>}
  </section>;
}
