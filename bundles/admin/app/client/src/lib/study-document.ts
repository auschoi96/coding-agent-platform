import type { TextContent } from 'pdfjs-dist/types/src/display/api';

import {
  DOCUMENT_ACCEPT,
  MAX_DOCUMENT_TEXT_BYTES,
  attachmentTextError as documentTextError,
  documentNameError,
  textLimitError,
} from '../../../shared/study-document';
export { DOCUMENT_ACCEPT, MAX_DOCUMENT_TEXT_BYTES, documentTextError };
export const MAX_DOCUMENT_PAGES = 30;
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
const encoder = new TextEncoder();
const tooLong = textLimitError(MAX_DOCUMENT_TEXT_BYTES);
const encrypted = 'Encrypted PDFs are unsupported. Choose an unencrypted copy you can share.';

class DocumentError extends Error {}

async function pdfText(data: Uint8Array, signal: AbortSignal): Promise<string> {
  const [pdf, worker] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
  ]);
  signal.throwIfAborted();
  pdf.GlobalWorkerOptions.workerSrc = worker.default;
  const task = pdf.getDocument({
    data,
    useWorkerFetch: false,
    useWasm: false,
    disableFontFace: true,
    stopAtErrors: true,
    verbosity: pdf.VerbosityLevel.ERRORS,
  });
  const cancel = () => void task.destroy().catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const doc = await task.promise;
    if (doc.numPages > MAX_DOCUMENT_PAGES) {
      throw new DocumentError(`Choose a PDF with at most ${MAX_DOCUMENT_PAGES} pages.`);
    }
    const { info } = await doc.getMetadata();
    if ('EncryptFilterName' in info && info.EncryptFilterName) throw new DocumentError(encrypted);

    // Bound the text as it arrives, even for a single highly compressed page.
    let bytes = 0;
    let text = '';
    let separator = '';
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      let first = true;
      const stream = page.streamTextContent() as ReadableStream<TextContent>;
      const reader = stream.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const item of value.items) {
            if (!('str' in item)) continue;
            if (item.str && (!first || item.str.trim())) {
              const part = separator + (first ? `[Page ${i}]\n` : '') + item.str;
              first = false;
              bytes += encoder.encode(part).length;
              if (bytes > MAX_DOCUMENT_TEXT_BYTES) throw new DocumentError(tooLong);
              text += part;
              separator = '';
            }
            if (text && item.hasEOL && !separator) separator = '\n';
          }
        }
      } finally {
        reader.releaseLock();
        page.cleanup();
      }
      if (text) separator = '\n\n';
    }
    if (!text.trim()) throw new DocumentError('No selectable PDF text found. Scans need OCR before attaching.');
    return text;
  } catch (error) {
    if (error instanceof pdf.PasswordException) throw new DocumentError(encrypted);
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!signal.aborted) await task.destroy();
  }
}

export async function extractStudyDocument(file: File, signal = new AbortController().signal): Promise<string> {
  signal.throwIfAborted();
  const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
  if (!DOCUMENT_ACCEPT.split(',').includes(extension)) {
    throw new DocumentError('Choose Markdown, TXT, CSV, JSON or a PDF with selectable text.');
  }
  const issue = documentNameError(file.name);
  if (issue) throw new DocumentError(issue);
  if (file.size > MAX_FILE_BYTES)
    throw new DocumentError(`Choose a file of ${MAX_FILE_BYTES / 1024 / 1024} MiB or less.`);
  const isPdf = extension === '.pdf';
  // TextDecoder strips a leading three-byte UTF-8 BOM. Nothing else can shrink plain text.
  if (!isPdf && file.size > MAX_DOCUMENT_TEXT_BYTES + 3) throw new DocumentError(tooLong);
  try {
    const data = new Uint8Array(await file.arrayBuffer());
    signal.throwIfAborted();
    const text = isPdf ? await pdfText(data, signal) : new TextDecoder('utf-8', { fatal: true }).decode(data);
    signal.throwIfAborted();
    const problem = documentTextError(text, file.name);
    if (problem) throw new DocumentError(problem);
    return text;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DocumentError) throw error;
    throw new DocumentError(
      isPdf
        ? 'Unable to read this PDF. Try exporting it again or attach UTF-8 text.'
        : 'Unable to read this file as UTF-8. Export it as UTF-8 text and try again.'
    );
  }
}
