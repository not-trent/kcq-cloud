import catalogue from './catalogue.json';

export const programmes = catalogue.programmes;
export const qualifications = ['Higher Certificate', 'Undergraduate', 'Postgraduate', 'Other', 'Unclassified'];

export function moduleInfo(module) {
  const label = module.name.split('/').at(-1).trim();
  const match = label.match(/\s+(Jan|Jul)(\d{2})\s+Y(\d+)\s+S(\d+)$/i);
  const info = catalogue.modules[module.id];
  return {
    title: label.replace(/\s+(Jan|Jul)\d{2}\s+Y\d+\s+S\d+$/i, '').replace(/\s+\(\d+\s*cr\)$/i, ''),
    ids: info?.ids || [],
    review: info?.review,
    year: module.year || (match ? '20' + match[2] : ''),
    intake: match?.[1],
    studyYear: match?.[3],
    semester: match?.[4],
    credits: label.match(/\((\d+)\s*cr\)/i)?.[1] || info?.credits,
  };
}

export function matchesLevel(level, category) {
  return !level || level === category || (level === 'Undergraduate' && category === 'Higher Certificate');
}

export function matchesModule(module, level, programme, year) {
  const info = moduleInfo(module);
  const alternate = !info.review && programmes.some(p => info.ids.includes(p.id) && matchesLevel(level, p.level));
  return (!programme || info.ids.includes(Number(programme))) &&
    (!year || info.year === year) && (alternate || matchesLevel(level, module.qualification));
}

export function scopeLabel(module) {
  const info = moduleInfo(module);
  const categories = programmes.filter(p => info.ids.includes(p.id)).map(p => p.level);
  const category = info.review ? 'Programme needs review' : categories.includes('Higher Certificate') && categories.includes('Undergraduate')
    ? 'Higher Certificate / Degree' : module.qualification;
  return [category, info.year && [info.intake, info.year].filter(Boolean).join(' '),
    info.studyYear && 'Year ' + info.studyYear, info.semester && 'Semester ' + info.semester,
    info.credits && info.credits + ' credits'].filter(Boolean).join(' · ');
}

export function guideInfo(guide) {
  return catalogue.guides[guide.id] || {
    title: guide.stated_module || guide.title.replace(/\.pdf$/i, ''),
    level: 'Unclassified', ids: [], edition: guide.stated_edition
  };
}

export function linkedIds(guide) {
  return [...new Set(guide.guide_sources.filter(source =>
    source.module_id && source.module_assignment === 'validated').map(source => source.module_id))];
}
