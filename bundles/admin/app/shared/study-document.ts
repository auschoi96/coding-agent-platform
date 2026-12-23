import { isInvisibleDisplayChar } from './change-types';

const encoder = new TextEncoder();
// Keep the smaller limit for visible drafts and selected session metadata,
// including their normalized text. Only attachments get the larger text budget.
export const MAX_TEXT_BYTES = 48 * 1024;
export const MAX_DOCUMENT_TEXT_BYTES = 96 * 1024;
// A single markup character can expand to six bytes. Leave room for the draft,
// replayed conversation and instructions even on turns with a full attachment.
export const MAX_DOCUMENT_BODY_BYTES = 128 * 1024;
export const DOCUMENT_ACCEPT = '.md,.markdown,.txt,.csv,.json,.pdf';

export function documentNameError(name: string): string | null {
  const invalidName = 'Use a plain filename up to 200 UTF-8 bytes ending in .pdf, .md, .markdown, .txt, .json or .csv.';
  if (
    encoder.encode(name).length > 200 ||
    !DOCUMENT_ACCEPT.split(',').includes(name.slice(name.lastIndexOf('.')).toLowerCase())
  ) {
    return invalidName;
  }
  const label = name.normalize('NFKC');
  if (
    label !== label.trim() ||
    label.startsWith('.') ||
    label.includes('..') ||
    /[/\\:\t\r\n\p{Cs}\u2044\u2215\u29f8]|%[a-f\d]{2}/iu.test(label) ||
    Array.from(name).some(isInvisibleDisplayChar)
  ) {
    return invalidName;
  }
  return null;
}

export function textLimitError(maxBytes: number): string {
  return `The text exceeds ${maxBytes / 1024} KiB in UTF-8. Choose a shorter excerpt.`;
}

export function documentTextError(text: string, maxBytes = MAX_TEXT_BYTES): string | null {
  if (text.length > maxBytes || encoder.encode(text).length > maxBytes) return textLimitError(maxBytes);
  if (!text.trim()) return 'Include readable, nonempty text before confirming.';
  if (text.includes('\0')) return 'The document contains binary data. Export it as UTF-8 text without invalid Unicode.';
  // Keep paragraph breaks, CRLF and table tabs. Reject lone carriage returns and malformed UTF-16.
  if (/\r(?!\n)|\p{Cs}/u.test(text) || Array.from(text).some(isInvisibleDisplayChar)) {
    return 'Remove control characters and invisible or invalid Unicode from the document.';
  }
  return null;
}

// Use the same reversible record for the browser's size check and the server's
// untrusted data fence, including filenames, embedded tags and Markdown fences.
export function studyDocumentBody({ name, text }: { name: string; text: string }): string {
  return JSON.stringify({ name, text }).replace(
    /[<>&`~]/g,
    (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')
  );
}

export function attachmentTextError(text: string, name = ''): string | null {
  const problem = documentTextError(text, MAX_DOCUMENT_TEXT_BYTES);
  if (problem) return problem;
  if (encoder.encode(studyDocumentBody({ name, text })).length > MAX_DOCUMENT_BODY_BYTES)
    return 'This document has too many special characters to send in full. Choose a shorter excerpt.';
  return null;
}
