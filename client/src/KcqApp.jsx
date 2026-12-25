import { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import { Archive, ArrowDownToLine, ChevronLeft, ChevronRight, Cloud, Expand, FolderOpen, ImagePlus, Images, LoaderCircle, Moon, Palette, Plus, Search, Sun, Upload, X } from 'lucide-react';
import { createModule, fetchModulesWithEntries, uploadModulePhoto } from './lib/supabaseData';
import { qualifications, programmes, matchesModule, matchesLevel, moduleInfo, scopeLabel } from './lib/catalogue';
import { GuideLibrary } from './LibraryAccess';
import { supabase, supabaseConfigError } from './lib/supabaseClient';
import { suggestAnswer } from './lib/guess';
import { applyTheme } from './lib/theme';
import './kcq.css';

const imageExtensions = new Set(['.avif', '.bmp', '.gif', '.heic', '.jpeg', '.jpg', '.png', '.tif', '.tiff', '.webp']);
const accentPalettes = [
  { id: 'sage', name: 'Sage', color: '#b7d866' },
  { id: 'teal', name: 'Teal', color: '#57c4b0' },
  { id: 'coral', name: 'Coral', color: '#f28b78' },
  { id: 'blue', name: 'Blue', color: '#729ce0' },
  { id: 'gold', name: 'Gold', color: '#e6b84f' },
];

function isImagePath(path) {
  const extension = path.match(/\.[^.\/]+$/)?.[0].toLowerCase();
  return imageExtensions.has(extension);
}

function getModuleLabel(name) {
  return name.split('/').at(-1)?.trim() || name.trim();
}

function groupFolderFiles(files) {
  const groups = new Map();
  for (const file of files) {
    if (!isImagePath(file.name) && !file.type.startsWith('image/')) continue;
    const pathParts = (file.webkitRelativePath || '').split('/').filter(Boolean);
    if (pathParts.length < 3) continue;
    const moduleName = pathParts.at(-2).trim();
    if (!moduleName) continue;
    if (!groups.has(moduleName)) groups.set(moduleName, []);
    groups.get(moduleName).push({ name: file.name, load: async () => file });
  }
  return groups;
}

async function groupZipImages(zipFile) {
  const zip = await JSZip.loadAsync(zipFile);
  const entries = Object.values(zip.files).filter((entry) => !entry.dir && isImagePath(entry.name) && !entry.name.includes('__MACOSX/'));
  if (!entries.length) throw new Error('This ZIP does not contain any supported image files.');

  const paths = entries.map((entry) => entry.name.split('/').filter(Boolean));
  const groups = new Map();

  entries.forEach((entry, index) => {
    const moduleName = paths[index].at(-2)?.trim();
    if (!moduleName) return;
    if (!groups.has(moduleName)) groups.set(moduleName, []);
    groups.get(moduleName).push({
      name: paths[index].at(-1),
      load: async () => new File([await entry.async('blob')], paths[index].at(-1), {
        type: imageMimeType(paths[index].at(-1)),
      }),
    });
  });
  return groups;
}

function imageMimeType(filename) {
  const extension = filename.match(/\.[^.]+$/)?.[0].toLowerCase();
  return ({
    '.avif': 'image/avif', '.bmp': 'image/bmp', '.gif': 'image/gif', '.heic': 'image/heic',
    '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.png': 'image/png', '.tif': 'image/tiff',
    '.tiff': 'image/tiff', '.webp': 'image/webp',
  })[extension] || 'application/octet-stream';
}

function MainApp() {
  const [theme, setTheme] = useState(() => localStorage.getItem('kcq-theme') === 'dark' ? 'dark' : 'light');
  const [accent, setAccent] = useState(() => accentPalettes.some((palette) => palette.id === localStorage.getItem('kcq-accent')) ? localStorage.getItem('kcq-accent') : 'sage');
  const [modules, setModules] = useState([]);
  const [selectedModuleId, setSelectedModuleId] = useState('');
  const [moduleName, setModuleName] = useState('');
  const [moduleSearch, setModuleSearch] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [connected, setConnected] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [installPrompt, setInstallPrompt] = useState(null);
  const fileInput = useRef(null);
  const folderInput = useRef(null);
  const zipInput = useRef(null);
  const [viewerPhotoId, setViewerPhotoId] = useState('');
  const [importProgress, setImportProgress] = useState(null);
  const [importDragging, setImportDragging] = useState(false);
  const touchStartX = useRef(null);

  const selectedModule = modules.find((module) => module.id === selectedModuleId) || null;
  const [level, setLevel] = useState('');
  const [programme, setProgramme] = useState('');
  const [guideRevision, setGuideRevision] = useState(0);
  const [year, setYear] = useState('');
  const scope = level || 'Unclassified';
  const validYear = !year || /^(19|20|21)[0-9]{2}$/.test(year);
  const scoped = modules.filter(m => matchesModule(m, level, programme, year));
  const selectedProgramme = programmes.find(p => p.id === Number(programme));
  const filteredModules = scoped.filter((module) => getModuleLabel(module.name).toLowerCase().includes(moduleSearch.trim().toLowerCase()));
  const photos = selectedModule?.entries || [];
  const savedQuestions = selectedModule?.savedQuestions || [];
  const [questionSearch, setQuestionSearch] = useState('');
  const filteredQuestions = useMemo(() => {
    const needle = questionSearch.trim().toLowerCase();
    if (!needle) return savedQuestions;
    return savedQuestions.filter((item) => `${item.question} ${item.answer}`.toLowerCase().includes(needle));
  }, [savedQuestions, questionSearch]);
  const filteredPhotos = useMemo(() => {
    const normalizedSearch = search.trim().toLowerCase();
    if (!normalizedSearch) return photos;
    return photos.filter((photo) => photo.screenshotName.toLowerCase().includes(normalizedSearch));
  }, [photos, search]);
  const activePhotoIndex = filteredPhotos.findIndex((photo) => photo.id === viewerPhotoId);
  const activePhoto = activePhotoIndex >= 0 ? filteredPhotos[activePhotoIndex] : null;

  useEffect(() => {
    applyTheme(theme);
    localStorage.setItem('kcq-theme', theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.dataset.accent = accent;
    localStorage.setItem('kcq-accent', accent);
  }, [accent]);

  const refreshModules = async (selectId = selectedModuleId) => {
    const data = await fetchModulesWithEntries();
    setModules(data);
    setConnected(true);
    if (selectId && data.some((module) => module.id === selectId)) {
      setSelectedModuleId(selectId);
    } else if (!data.some((module) => module.id === selectedModuleId)) {
      setSelectedModuleId('');
    }
  };

  useEffect(() => {
    if (supabaseConfigError) {
      setError(supabaseConfigError);
      setLoading(false);
      return;
    }

    refreshModules().catch((loadError) => {
      setConnected(false);
      setError(loadError.message || 'Could not load your cloud library.');
    })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!viewerPhotoId || activePhoto) return;
    setViewerPhotoId('');
  }, [activePhoto, viewerPhotoId]);

  useEffect(() => {
    if (!activePhoto) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setViewerPhotoId('');
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        moveViewer(-1);
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        moveViewer(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [activePhoto, activePhotoIndex, filteredPhotos]);

  useEffect(() => {
    const handleInstallPrompt = (event) => {
      event.preventDefault();
      setInstallPrompt(event);
    };
    window.addEventListener('beforeinstallprompt', handleInstallPrompt);
    return () => window.removeEventListener('beforeinstallprompt', handleInstallPrompt);
  }, []);

  const addModule = async (event) => {
    event.preventDefault();
    const name = moduleName.trim();
    if (!name) return;
    setError('');
    setNotice('');
    try {
      const module = await createModule(name, scope, year);
      setModuleName('');
      await refreshModules(module.id);
      setNotice(`“${module.name}” is ready for photos.`);
    } catch (createError) {
      setError(createError.message || 'Could not create that module.');
    }
  };

  const uploadPhotos = async (fileList) => {
    const files = Array.from(fileList || []).filter((file) => file.type.startsWith('image/'));
    if (!selectedModule || !files.length || uploading) return;
    setUploading(true);
    setError('');
    setNotice('');
    let uploaded = 0;
    try {
      for (const file of files) {
        await uploadModulePhoto({ moduleId: selectedModule.id, slug: selectedModule.slug, file });
        uploaded += 1;
      }
      await refreshModules(selectedModule.id);
      setNotice(`${uploaded} photo${uploaded === 1 ? '' : 's'} uploaded to ${getModuleLabel(selectedModule.name)}.`);
    } catch (uploadError) {
      await refreshModules(selectedModule.id).catch(() => {});
      setError(uploadError.message || `Uploaded ${uploaded} of ${files.length} photos. Try the rest again.`);
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const importModuleGroups = async (groups) => {
    const total = [...groups.values()].reduce((sum, files) => sum + files.length, 0);
    if (!validYear) return setError('Enter a four-digit academic year or clear the year.');
    if (!total) {
      setError('No images were found. Choose a folder containing module folders and image files.');
      return;
    }

    setUploading(true);
    setError('');
    setNotice('');
    setImportProgress({ done: 0, total, moduleName: 'Preparing import' });
    let uploaded = 0;
    let firstModuleId = '';
    try {
      const knownModules = [...modules];
      for (const [name, photosToUpload] of groups) {
        let module = knownModules.find((item) => item.qualification === scope && item.year === year && getModuleLabel(item.name).toLowerCase() === name.toLowerCase());
        if (!module) {
          module = await createModule(name, scope, year);
          module = { ...module, entries: [], year };
          knownModules.push(module);
        }
        if (!firstModuleId) firstModuleId = module.id;

        for (const photo of photosToUpload) {
          setImportProgress({ done: uploaded, total, moduleName: name });
          const file = await photo.load();
          await uploadModulePhoto({ moduleId: module.id, slug: module.slug, file });
          uploaded += 1;
          setImportProgress({ done: uploaded, total, moduleName: name });
        }
      }
      await refreshModules(firstModuleId || selectedModuleId);
      setNotice(`Imported ${uploaded} photo${uploaded === 1 ? '' : 's'} across ${groups.size} module${groups.size === 1 ? '' : 's'}.`);
    } catch (importError) {
      await refreshModules(firstModuleId || selectedModuleId).catch(() => {});
      setError(`${importError.message || 'Import stopped.'}${uploaded ? ` Uploaded ${uploaded} of ${total} photos.` : ''}`);
    } finally {
      setUploading(false);
      setImportProgress(null);
      if (folderInput.current) folderInput.current.value = '';
      if (zipInput.current) zipInput.current.value = '';
    }
  };

  const importFolder = async (fileList) => {
    const groups = groupFolderFiles(Array.from(fileList || []));
    await importModuleGroups(groups);
  };

  const importZip = async (file) => {
    if (!file) return;
    setUploading(true);
    setError('');
    setNotice('Reading ZIP...');
    try {
      const groups = await groupZipImages(file);
      setUploading(false);
      await importModuleGroups(groups);
    } catch (importError) {
      setError(importError.message || 'Could not read this ZIP file.');
      setUploading(false);
      if (zipInput.current) zipInput.current.value = '';
    }
  };

  const moveViewer = (direction) => {
    if (filteredPhotos.length < 2 || activePhotoIndex < 0) return;
    const nextIndex = (activePhotoIndex + direction + filteredPhotos.length) % filteredPhotos.length;
    setViewerPhotoId(filteredPhotos[nextIndex].id);
  };

  const handleImportDrop = (event) => {
    event.preventDefault();
    setImportDragging(false);
    const files = Array.from(event.dataTransfer.files || []);
    const zipFile = files.find((file) => file.name.toLowerCase().endsWith('.zip'));
    if (zipFile) {
      importZip(zipFile);
    } else {
      setError('For a whole collection, choose the parent folder or drop a ZIP file here.');
    }
  };

  const installApp = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    setInstallPrompt(null);
  };

  const totalPhotos = modules.reduce((count, module) => count + module.entries.length, 0);

  return (
    <div className="app-frame">
      <aside className="sidebar">
        <a className="brand" href="/" aria-label="KCQ Cloud home">
          <span className="brand-mark"><Images size={19} strokeWidth={2.2} /></span>
          <span className="brand-copy"><strong>KCQ Cloud</strong><small>STUDY LIBRARY</small></span>
        </a>

        <div className="scope-fields">
          <label>Qualification<select value={level} onChange={e => {
            setLevel(e.target.value); setProgramme(''); setYear(''); setSelectedModuleId(''); setModuleSearch(''); setNotice(''); setError('');
          }}>
            <option value="">All qualifications</option>
            {qualifications.map(q => <option key={q} value={q}>{q} ({modules.filter(m => matchesModule(m, q, '', '')).length})</option>)}
          </select></label>
          <label>Academic year<input type="text" inputMode="numeric" list="years" placeholder="All" maxLength={4} value={year}
            onChange={e => { setYear(e.target.value.replace(/[^0-9]/g, '')); setSelectedModuleId(''); setNotice(''); }} /></label>
          <datalist id="years">{[...new Set(modules.map(m => moduleInfo(m).year).filter(Boolean))].sort().reverse().map(y => <option key={y} value={y} />)}</datalist>
          <label className="programme-filter">MANCOSA programme<select value={programme} onChange={e => { setProgramme(e.target.value); setSelectedModuleId(''); setModuleSearch(''); }}>
            <option value="">All programmes</option>
            {programmes.filter(p => matchesLevel(level, p.level)).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select></label>
        </div>
        <div className="sidebar-section-heading">
          <span>YOUR MODULES</span><span className="module-total">{scoped.length.toString().padStart(2, '0')}</span>
        </div>
        <form className="module-form" onSubmit={addModule}>
          <label className="sr-only" htmlFor="module-name">New module name</label>
          <input id="module-name" value={moduleName} onChange={(event) => setModuleName(event.target.value)} placeholder={level ? "New module" : "New unclassified module"} maxLength={80} />
          <button type="submit" className="add-module-button" disabled={!moduleName.trim() || !validYear} aria-label="Create module" title="Create module"><Plus size={18} /></button>
        </form>
        <label className="search-box module-search"><Search size={16} /><span className="sr-only">Search modules</span><input aria-label="Search modules" value={moduleSearch} onChange={(event) => setModuleSearch(event.target.value)} placeholder="Find a module" /></label>

        <nav className="module-nav" aria-label="Modules">
          <button type="button" className={`module-link${!selectedModule ? ' is-active' : ''}`} onClick={() => { setSelectedModuleId(''); setSearch(''); setNotice(''); setError(''); }}>Overview</button>
          {filteredModules.map((module) => (
            <button key={module.id} type="button" className={`module-link${module.id === selectedModuleId ? ' is-active' : ''}`} onClick={() => { setSelectedModuleId(module.id); setSearch(''); setNotice(''); setError(''); }}>
              <span className="module-dot" />
              <span className="module-link-name">{moduleInfo(module).title}<small>{scopeLabel(module)}</small></span>
              <span className="module-photo-count">{module.entries.length + (module.savedQuestions?.length || 0)}</span>
            </button>
          ))}
          {!loading && modules.length > 0 && filteredModules.length === 0 && <p className="sidebar-empty">No modules match that search.</p>}
          {!loading && modules.length === 0 && <p className="sidebar-empty">Your first module starts here.</p>}
        </nav>

        <div className="sidebar-bottom">
          <div className="cloud-status"><span className={`status-light${connected ? '' : ' is-offline'}`} /><span>{connected ? 'Cloud connected' : 'Cloud not connected'}</span><Cloud size={15} /></div>
          <p>Your modules are shared across your devices.</p>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumb"><span>LIBRARY</span><span className="breadcrumb-slash">/</span><span>{selectedModule ? getModuleLabel(selectedModule.name) : 'OVERVIEW'}</span></div>
          <div className="topbar-actions">
            <button type="button" className="theme-toggle" onClick={() => setTheme((current) => current === 'light' ? 'dark' : 'light')} aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} mode`} title={`Switch to ${theme === 'light' ? 'dark' : 'light'} mode`}>
              {theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
              <span>{theme === 'light' ? 'Dark' : 'Light'}</span>
            </button>
            <details className="palette-menu">
              <summary className="palette-trigger" aria-label="Choose accent color" title="Choose accent color"><Palette size={16} /><span>Palette</span></summary>
              <div className="palette-options" role="group" aria-label="Accent color palette">
                {accentPalettes.map((palette) => <button key={palette.id} type="button" className="palette-option" aria-label={`${palette.name} palette`} aria-pressed={accent === palette.id} onClick={(event) => {
                  setAccent(palette.id);
                  event.currentTarget.closest('details')?.removeAttribute('open');
                }}>
                  <span className="palette-swatch" style={{ '--swatch-color': palette.color }} />
                  <span>{palette.name}</span>
                </button>)}
              </div>
            </details>
            {installPrompt && <button type="button" className="install-button" onClick={installApp}><ArrowDownToLine size={16} />Install app</button>}
            <span className="secure-chip"><Cloud size={15} />{connected ? 'Shared cloud library' : 'Cloud setup needed'}</span>
          </div>
        </header>

        <div className="content-wrap">
          <section className="welcome-row">
            <div>
              <p className="eyebrow">SHARED LIBRARY</p>
              <h1>{selectedModule ? moduleInfo(selectedModule).title : selectedProgramme?.name || level || 'Study library'}</h1>
              <p className="welcome-copy">{selectedModule ? `${scopeLabel(selectedModule)} · ${photos.length} ${photos.length === 1 ? 'photo' : 'photos'} · ${savedQuestions.length} saved ${savedQuestions.length === 1 ? 'question' : 'questions'}` : scoped.length + ' modules · ' + scoped.reduce((sum, m) => sum + m.savedQuestions.length, 0) + ' questions · ' + scoped.reduce((sum,m) => sum + m.entries.length, 0) + ' photos'}</p>
            </div>
            <div className="welcome-actions">
              <button type="button" className="import-action" onClick={() => folderInput.current?.click()} disabled={uploading}><FolderOpen size={16} />Import folder</button>
              <button type="button" className="import-action" onClick={() => zipInput.current?.click()} disabled={uploading}><Archive size={16} />Import ZIP</button>
              {selectedModule && <button type="button" className="primary-button" onClick={() => fileInput.current?.click()} disabled={uploading}>
                {uploading ? <LoaderCircle className="spin" size={18} /> : <Upload size={17} />}
                {uploading ? 'Uploading' : 'Upload photos'}
              </button>}
            </div>
            <input ref={fileInput} className="sr-only" type="file" accept="image/*" multiple onChange={(event) => uploadPhotos(event.target.files)} />
            <input ref={folderInput} className="sr-only" type="file" accept="image/*" multiple webkitdirectory="" directory="" onChange={(event) => importFolder(event.target.files)} />
            <input ref={zipInput} className="sr-only" type="file" accept=".zip,application/zip" onChange={(event) => importZip(event.target.files?.[0])} />
          </section>
          {selectedProgramme && !selectedModule && <p className="catalogue-note">
            {selectedProgramme.level} · NQF {selectedProgramme.nqf} · {selectedProgramme.credits} programme credits · <a href={selectedProgramme.url} target="_blank" rel="noreferrer">MANCOSA 2026 prospectus</a>
          </p>}
          {selectedModule && moduleInfo(selectedModule).ids.length > 0 && <details className="guide-panel">
            <summary>{moduleInfo(selectedModule).review ? 'Programme matches to review' : 'MANCOSA programme matches'}</summary>
            {moduleInfo(selectedModule).review && <p>The January offering says Semester 2. The degree schedules list Semester 1 and the Higher Certificate lists the module without a semester.</p>}
            <ul>{programmes.filter(p => moduleInfo(selectedModule).ids.includes(p.id)).map(p =>
              <li key={p.id}><a href={p.url} target="_blank" rel="noreferrer">{p.name}</a> · NQF {p.nqf}</li>)}</ul>
          </details>}

          {(error || notice) && <div className={`feedback ${error ? 'feedback-error' : 'feedback-success'}`} role={error ? 'alert' : 'status'}>{error || notice}<button type="button" onClick={() => { setError(''); setNotice(''); }} aria-label="Dismiss message"><X size={16} /></button></div>}

          {importProgress && <div className="import-progress" role="status" aria-live="polite">
            <div className="import-progress-copy"><span>{importProgress.done} of {importProgress.total} photos</span><span>{importProgress.moduleName}</span></div>
            <div className="import-progress-track"><span style={{ width: `${(importProgress.done / importProgress.total) * 100}%` }} /></div>
          </div>}

          <section className={`collection-import${importDragging ? ' is-dragging' : ''}`} onDragEnter={(event) => { event.preventDefault(); setImportDragging(true); }} onDragOver={(event) => event.preventDefault()} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setImportDragging(false); }} onDrop={handleImportDrop}>
            <span className="collection-import-icon"><FolderOpen size={19} /></span>
            <div className="collection-import-copy"><strong>{importDragging ? 'Drop your ZIP to import it' : 'Import a whole collection'}</strong><span>Choose a parent folder or a ZIP with one folder per module.</span></div>
            <span className="collection-import-hint">Module folders become modules</span>
          </section>

          {!selectedModule && !loading && !!modules.length && <div className="guide-panel"><h2>Choose a module</h2>
            <div className="module-grid">{filteredModules.map(m => <button className="module-choice" key={m.id} onClick={() => { setSelectedModuleId(m.id); setSearch(''); setNotice(''); }}>{moduleInfo(m).title}<small>{scopeLabel(m)} · {m.savedQuestions.length} questions</small></button>)}</div>
            {!filteredModules.length && <p>No matching modules. Change the filters or create a module above.</p>}
          </div>}
          {supabase && !loading && <GuideLibrary key={selectedModuleId} moduleId={selectedModuleId} modules={modules} scopeIds={level || programme || year ? scoped.map(m => m.id) : null} level={level} programme={programme} year={year} revision={guideRevision} onChange={() => setGuideRevision(v => v + 1)} onSelect={setSelectedModuleId} />}
          {!selectedModule && !loading && !modules.length && (
            <section className="first-module glass-panel">
              <span className="first-module-icon"><ImagePlus size={24} /></span>
              <div><h2>Start with a module</h2><p>Create a module on the left. Then add photos to keep everything together.</p></div>
            </section>
          )}

          {selectedModule && (
            <>
              {savedQuestions.length > 0 && (
                <section className="saved-questions">
                  <div className="gallery-toolbar">
                    <div className="gallery-title"><h2>Saved questions</h2><span>{savedQuestions.length}</span></div>
                    <label className="search-box"><Search size={16} /><span className="sr-only">Search questions</span><input value={questionSearch} onChange={(event) => setQuestionSearch(event.target.value)} placeholder="Find a question" /></label>
                  </div>
                  <div className="question-list">
                    {filteredQuestions.map((item) => (
                      <article className="question-card" key={item.id}>

                        <span className="trust" data-trust={item.trust}>{item.trust}</span>
                        <p className="question-text">{item.question}</p>
                        {item.trust === 'Disputed' ? <p className="question-unconfirmed">Conflicting reviews · Marked correct: {item.confirmed.join(' / ') || item.answer}{item.wrong.length ? ' · Marked wrong: ' + item.wrong.join(' / ') : ''}</p> : item.answer
                          ? <p className="question-answer">{item.trust === 'Unknown' ? 'Saved answer (source unrecorded)' : 'Answer'}: {item.answer}{item.evidence && <small className="answer-evidence">{item.evidence}</small>}</p>
                          : <p className="question-unconfirmed">Answer not confirmed yet{item.wrong.length ? ` — not: ${item.wrong.join(' / ')}` : ''}</p>}
                        {!item.answer && item.trust !== 'Disputed' && item.wrong.length > 0 && (() => {
                          const guess = suggestAnswer(item);
                          return guess ? <p className="question-guess">Inferred: {guess.option} <small>(best guess, {guess.remaining} {guess.remaining === 1 ? 'option' : 'options'} left — not confirmed)</small></p> : null;
                        })()}
                        {item.options.length > 0 && (
                          <ul className="question-options">
                            {item.options.map((option) => <li key={option} className={item.trust === 'Verified' && option === item.answer ? 'is-correct' : item.wrong.includes(option) ? 'is-wrong' : ''}>{option}</li>)}
                          </ul>
                        )}
                      </article>
                    ))}
                    {!filteredQuestions.length && <p className="sidebar-empty">No questions match that search.</p>}
                  </div>
                </section>
              )}

              <section className={`upload-panel${dragging ? ' is-dragging' : ''}`} onDragEnter={(event) => { event.preventDefault(); setDragging(true); }} onDragOver={(event) => event.preventDefault()} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false); }} onDrop={(event) => { event.preventDefault(); setDragging(false); uploadPhotos(event.dataTransfer.files); }}>
                <div className="upload-symbol"><ImagePlus size={21} /></div>
                <div className="upload-copy"><strong>{dragging ? 'Drop to add to this module' : 'Add photos to this module'}</strong><span>Choose images or drag them into this space</span></div>
                <button type="button" className="browse-button" onClick={() => fileInput.current?.click()} disabled={uploading}>Browse files</button>
              </section>

              <div className="gallery-toolbar">
                <div className="gallery-title"><h2>Photos</h2><span>{photos.length}</span></div>
                <label className="search-box"><Search size={16} /><span className="sr-only">Search photos</span><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Find a photo" /></label>
              </div>

              {loading ? <div className="loading-state"><LoaderCircle className="spin" size={22} /><span>Loading your library</span></div> : filteredPhotos.length ? (
                <div className="photo-grid">
                  {filteredPhotos.map((photo) => (
                    <article className="photo-card" key={photo.id}>
                      <div className="photo-image-wrap"><button type="button" className="photo-open" onClick={() => setViewerPhotoId(photo.id)} aria-label={`Open ${photo.screenshotName}`}><img src={photo.screenshot} alt="" loading="lazy" /><span className="photo-open-hint"><Expand size={15} /></span></button></div>
                      <div className="photo-caption"><span title={photo.screenshotName}>{photo.screenshotName || 'Untitled photo'}</span><time>{photo.createdAt ? new Date(photo.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : ''}</time></div>
                    </article>
                  ))}
                </div>
              ) : (
                <div className="empty-gallery"><span className="empty-icon"><Images size={24} /></span><h3>{search ? 'No photos found' : 'Nothing here yet'}</h3><p>{search ? 'Try a different file name.' : 'The photos you add to this module will appear here.'}</p></div>
              )}
            </>
          )}

          {!selectedModule && modules.length > 0 && <div className="overview-strip"><span><Images size={17} />{totalPhotos} photos across your library</span><span>Select a module to view its collection</span></div>}
          <footer className="page-footer"><span>KCQ CLOUD</span><span>One library, wherever you are.</span></footer>
        </div>
      </main>

      {activePhoto && <div className="photo-viewer" role="presentation" onClick={() => setViewerPhotoId('')}>
        <section className="viewer-dialog" role="dialog" aria-modal="true" aria-label={`Photo ${activePhotoIndex + 1} of ${filteredPhotos.length}`} onClick={(event) => event.stopPropagation()}>
          <header className="viewer-header">
            <div className="viewer-title"><strong>{activePhoto.screenshotName || 'Photo'}</strong><span>{selectedModule ? getModuleLabel(selectedModule.name) : ''} · {activePhotoIndex + 1} / {filteredPhotos.length}</span></div>
              <button type="button" className="viewer-close" onClick={() => setViewerPhotoId('')} aria-label="Close photo viewer" autoFocus><X size={21} /></button>
          </header>
          <div className="viewer-stage" onTouchStart={(event) => { touchStartX.current = event.touches[0].clientX; }} onTouchEnd={(event) => {
            if (touchStartX.current === null) return;
            const distance = event.changedTouches[0].clientX - touchStartX.current;
            if (Math.abs(distance) > 55) moveViewer(distance > 0 ? -1 : 1);
            touchStartX.current = null;
          }}>
            {filteredPhotos.length > 1 && <button type="button" className="viewer-nav viewer-previous" onClick={() => moveViewer(-1)} aria-label="Previous photo"><ChevronLeft size={26} /></button>}
            <img className="viewer-image" src={activePhoto.screenshot} alt={activePhoto.screenshotName || `Photo in ${selectedModule ? getModuleLabel(selectedModule.name) : 'your library'}`} />
            {filteredPhotos.length > 1 && <button type="button" className="viewer-nav viewer-next" onClick={() => moveViewer(1)} aria-label="Next photo"><ChevronRight size={26} /></button>}
          </div>
          <footer className="viewer-footer"><span>Use ← → to browse, Esc to close</span><span>{activePhoto.createdAt ? new Date(activePhoto.createdAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }) : ''}</span></footer>
        </section>
      </div>}
    </div>
  );
}

export default function KcqApp() {
  return <MainApp />;
}
