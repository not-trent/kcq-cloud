import { useEffect, useState } from 'react';
import FigureNotes from './FigureNotes';
import { supabase } from './lib/supabaseClient';

export function GuideLibrary({ moduleId, scopeIds }) {
  const [docs, setDocs] = useState([]);
  const [revision, setRevision] = useState(0);
  const [draft, setDraft] = useState(null);
  const [reading, setReading] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    let query = supabase.from('guide_documents')
      .select('id,title,char_count,completeness,review_status,guide_sources(module_id)')
      .order('title');
    query = query.eq('review_status', 'approved');
    query.then(({ data, error }) => {
      if (!active) return;
      if (error) setError(error.message);
      else setDocs(data);
    });
    return () => { active = false; };
  }, [moduleId, revision]);

  const visible = docs.filter(doc => moduleId ? doc.guide_sources.some(s => s.module_id === moduleId)
    : !scopeIds || doc.guide_sources.some(s => scopeIds.includes(s.module_id)));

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
      setRevision(v => v + 1);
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
    <div className="guide-row"><h2>{moduleId ? 'Module guides' : 'All guides'} · {visible.length}</h2>
      {moduleId && <label className="import-action">Import PDF
        <input className="sr-only" type="file" accept=".pdf,application/pdf" disabled={!!busy} onChange={inspect} />
      </label>}
    </div>
    <small>{moduleId ? 'Review your text before sharing. The PDF stays on your device. Duplicate text in this module is discarded along with any new notes.' : 'Choose a module to contribute a PDF.'}</small>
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
    {visible.map(doc => <div key={doc.id}>
      <div className="guide-row">
        <button className="guide-title" disabled={!!busy} onClick={() => read(doc)} aria-expanded={reading?.id === doc.id}>
          {doc.title} · {doc.char_count.toLocaleString()} characters{doc.completeness === 'partial' && ' · Partial'}
        </button>
      </div>
      {reading?.id === doc.id && <><textarea aria-label={doc.title} readOnly value={reading.body} />
        <button className="import-action" onClick={() => {
          const link = document.createElement('a');
          link.href = URL.createObjectURL(new Blob(['# ', doc.title, '\n\n', reading.body], {type:'text/markdown;charset=utf-8'}));
          link.download = doc.title.replace(/[^\p{L}\p{N} -]/gu,'_') + '.md';
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 2000);
        }}>Download Markdown</button></>}
    </div>)}
  </section>;
}
