// This module is lazy-loaded so browsing the library never loads the PDF parser.
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';

export async function inspectGuide(file, progress, workerUrl) {
  if (!file || file.size > 50 * 1024 * 1024) throw new Error('Choose a PDF up to 50 MB.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!new TextDecoder().decode(bytes.subarray(0, 1024)).includes('%PDF-')) {
    throw new Error('This file does not look like a PDF.');
  }
  if (workerUrl) GlobalWorkerOptions.workerSrc = workerUrl;
  const task = getDocument({ data: bytes, isEvalSupported: false, stopAtErrors: true });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 1500) throw new Error('This guide exceeds 1,500 pages.');
    const pages = [], empty = [], hints = [];
    let size = 0;
    for (let i = 1; i <= pdf.numPages; i++) {
      progress('Reading page ' + i + ' of ' + pdf.numPages);
      const page = await pdf.getPage(i);
      const { items } = await page.getTextContent();
      const text = items.map(item => (item.str || '') + (item.hasEOL ? '\n' : ' '))
        .join('').replace(/\0/g, '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
      if (!text) empty.push(i);
      const label = text.match(/\b(?:figure|fig\.?|diagram|chart)\s+\d+(?:[.-]\d+)*[a-z]?\b/i)?.[0];
      if (label) hints.push({page:i, label});
      size += text.length + 2;
      if (size > 4000000) throw new Error('This guide exceeds 4 million characters.');
      pages.push(text);
      page.cleanup();
    }
    const body = pages.join('\n\n').trim();
    if (body.replace(/\s/g, '').length < 40 || !/[\p{L}]{3}/u.test(body)) {
      throw new Error('Too little readable text. Run OCR on scanned pages before importing.');
    }
    return { body, empty, hints, file, notes: [], count: pdf.numPages, title: file.name.replace(/\.pdf$/i, '').slice(0, 200) };
  } catch (error) {
    if (error.name === 'PasswordException') throw new Error('Choose an unlocked PDF.');
    throw error;
  } finally {
    await task.destroy();
  }
}

export async function renderPage(file, number, canvas) {
  const task = getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(number);
    const size = page.getViewport({scale:1});
    const viewport = page.getViewport({scale:1800 / Math.max(size.width,size.height)});
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({canvasContext: canvas.getContext('2d'),viewport}).promise;
  } finally {
    await task.destroy();
  }
}
