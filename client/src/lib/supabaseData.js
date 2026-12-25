import { supabase } from './supabaseClient';
import { slugify } from './slugify';

async function createSignedUrlMap(paths) {
  const uniquePaths = [...new Set(paths.filter(Boolean))];
  if (!uniquePaths.length) return {};

  const map = {};
  const batchSize = 1000;
  for (let from = 0; from < uniquePaths.length; from += batchSize) {
    const batch = uniquePaths.slice(from, from + batchSize);
    const { data, error } = await supabase.storage.from('screenshots').createSignedUrls(batch, 60 * 60);
    if (error) throw error;

    data.forEach((item, index) => {
      map[batch[index]] = item.signedUrl;
    });
  }
  return map;
}

function mapQuestionRow(row, signedUrlMap) {
  return {
    id: row.id,
    question: row.question,
    answer: row.answer,
    uploadedBy: row.uploaded_by,
    screenshot: row.image_path ? signedUrlMap[row.image_path] || '' : '',
    screenshotName: row.image_path ? row.image_path.split('/').pop() : '',
    imagePath: row.image_path,
    imageHash: row.image_hash,
    status: row.status,
    createdAt: row.created_at,
    ocrText: row.ocr_text,
    inferredOptions: row.options || [],
  };
}

// Text questions saved by the Moodle extension keep wrong picks as JSON in ocr_text.
function mapSavedQuestion(row) {
  let data;
  try { data = JSON.parse(row.ocr_text || '{}'); } catch { data = {}; }
  const strings = (values) => Array.isArray(values) ? values.filter((v) => typeof v === 'string') : [];
  const wrong = strings(data?.wrong);
  const confirmed = strings(data?.confirmed);
  const norm = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const answer = norm(row.answer || '');
  const wrongKeys = new Set(wrong.map(norm).filter(Boolean));
  const optionKeys = [...new Set(strings(row.options).map(norm).filter(Boolean))];
  const legacy = row.uploaded_by === 'Moodle helper' && row.status === 'correct' &&
    Array.isArray(data?.wrong) && data.confirmed === undefined && data.inferred === undefined &&
    answer && optionKeys.includes(answer);
  const remaining = optionKeys.filter(option => !wrongKeys.has(option));
  const legacyVerified = legacy && wrong.length === 0;
  const legacyInferred = legacy && optionKeys.length >= 3 && remaining.length === 1 && remaining[0] === answer;
  const disputed = confirmed.length > 1 || confirmed.some(a => wrongKeys.has(norm(a))) ||
    (answer && wrongKeys.has(answer));
  let trust = 'Unknown';
  let evidence = '';
  if (disputed) trust = 'Disputed';
  else if (legacyVerified || (answer && confirmed.some(a => norm(a) === answer))) {
    trust = 'Verified';
    evidence = 'Marked correct in Moodle';
  } else if (legacyInferred || (data?.inferred && answer)) {
    trust = 'Inferred';
    evidence = 'One option remained after elimination';
  } else if (legacy) {
    trust = 'Recorded correct';
    evidence = 'The original import did not record how this answer was confirmed';
  }
  return {
    id: row.id,
    question: row.question,
    answer: row.answer,
    options: row.options || [],
    wrong, confirmed, trust, evidence,
    createdAt: row.created_at,
  };
}

export async function fetchModulesWithEntries() {
  const { data: moduleRows, error: modulesError } = await supabase
    .from('modules')
    .select('*')
    .order('created_at', { ascending: true });
  if (modulesError) throw modulesError;

  const questionRows = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from('questions')
      .select('*')
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    questionRows.push(...data);
    if (data.length < pageSize) break;
  }

  const signedUrlMap = await createSignedUrlMap(questionRows.filter((row) => row.image_path).map((row) => row.image_path));

  return moduleRows.map((moduleRow) => ({
    id: moduleRow.id,
    name: moduleRow.name,
    qualification: moduleRow.qualification || 'Unclassified',
    year: moduleRow.academic_year || '',
    slug: moduleRow.slug,
    createdAt: moduleRow.created_at,
    entries: questionRows
      .filter((row) => row.module_id === moduleRow.id && row.image_path)
      .map((row) => mapQuestionRow(row, signedUrlMap)),
    savedQuestions: questionRows
      .filter((row) => row.module_id === moduleRow.id && !row.image_path && row.question)
      .map(mapSavedQuestion),
  }));
}

export async function createModule(name, qualification = 'Unclassified', year = '') {
  const trimmed = name.trim();
  const fields = { name: trimmed, slug: slugify(trimmed) };
  if (qualification !== 'Unclassified' || year) Object.assign(fields, { qualification, academic_year: year });
  const { data, error } = await supabase
    .from('modules')
    .insert(fields)
    .select()
    .single();
  if (error?.code === '23505') throw new Error('A module with that name already exists.');
  if (error) throw error;
  return data;
}

export async function findDuplicateQuestion(moduleId, imageHash) {
  const { data, error } = await supabase
    .from('questions')
    .select('*')
    .eq('module_id', moduleId)
    .eq('image_hash', imageHash)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;

  const signedUrlMap = await createSignedUrlMap([data.image_path]);
  return mapQuestionRow(data, signedUrlMap);
}

export async function uploadQuestionEntry({ moduleId, slug, file, question, answer, options, ocrText, imageHash, uploadedBy }) {
  const objectPath = `${slug}/${Date.now()}-${crypto.randomUUID()}.webp`;
  const { error: uploadError } = await supabase.storage
    .from('screenshots')
    .upload(objectPath, file, { contentType: 'image/webp' });
  if (uploadError) throw uploadError;

  const { data, error } = await supabase
    .from('questions')
    .insert({
      module_id: moduleId,
      question,
      answer,
      options,
      status: 'unreviewed',
      image_path: objectPath,
      image_hash: imageHash,
      ocr_text: ocrText,
      uploaded_by: uploadedBy,
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function uploadModulePhoto({ moduleId, slug, file }) {
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(-100) || 'photo';
  const objectPath = `${slug}/${crypto.randomUUID()}-${safeName}`;
  const { error: uploadError } = await supabase.storage
    .from('screenshots')
    .upload(objectPath, file, { contentType: file.type || 'application/octet-stream' });
  if (uploadError) throw uploadError;

  const { error: insertError } = await supabase
    .from('questions')
    .insert({ module_id: moduleId, image_path: objectPath, uploaded_by: 'Shared library' });
  if (insertError) {
    await supabase.storage.from('screenshots').remove([objectPath]);
    throw insertError;
  }
}
