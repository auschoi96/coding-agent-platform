import { isInvisibleDisplayChar } from './change-types';

const encoder = new TextEncoder();
export const MAX_TEXT_BYTES = 48 * 1024;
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

export function documentTextError(text: string): string | null {
  if (text.length > MAX_TEXT_BYTES || encoder.encode(text).length > MAX_TEXT_BYTES)
    return 'The text exceeds 48 KiB in UTF-8. Choose a shorter excerpt.';
  if (!text.trim()) return 'Include readable, nonempty text before confirming.';
  if (text.includes('\0')) return 'The document contains binary data. Export it as UTF-8 text without invalid Unicode.';
  // Keep paragraph breaks, CRLF and table tabs. Reject lone carriage returns and malformed UTF-16.
  if (/\r(?!\n)|\p{Cs}/u.test(text) || Array.from(text).some(isInvisibleDisplayChar)) {
    return 'Remove control characters and invisible or invalid Unicode from the document.';
  }
  return null;
}
