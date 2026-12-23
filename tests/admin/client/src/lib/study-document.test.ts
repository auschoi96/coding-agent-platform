import { describe, expect, it, vi } from 'vitest';
import { documentTextError, extractStudyDocument, MAX_DOCUMENT_PAGES } from '@/lib/study-document';

// Node loads PDF.js's own adjacent worker module instead of Vite's browser asset URL.
vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({ default: './pdf.worker.min.mjs' }));

// Small ASCII PDF with a real cross-reference table. Blank pages have no text layer.
function pdfFile(...pages: string[]) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const page of pages) {
    const lines = page
      .split('\n')
      .map((line) => `(${line}) Tj`)
      .join(' T* ');
    const stream = page ? `BT /F 10 Tf 12 TL 20 760 Td ${lines} ET` : '';
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
    );
  }
  let data = '%PDF-1.4\n';
  let refs = '0000000000 65535 f \n';
  objects.forEach((obj, i) => {
    refs += `${String(data.length).padStart(10, '0')} 00000 n \n`;
    data += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const size = objects.length + 1;
  data += `xref\n0 ${size}\n${refs}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${data.length}\n%%EOF\n`;
  return new File([data], 'notes.PDF');
}

describe('study documents', () => {
  it.each([
    ['md', '# Résumé\n<example>\n'],
    ['MARKDOWN', '## Criteria\n- Keep totals\n'],
    ['txt', 'Check totals\r\nRegion\tAmount\r\n'],
    ['csv', 'id,amount,note\r\n001,10,"first, entry"\r\n002,=1+2,total\r\n'],
    ['json', '{ "expected": [1, 2], "rule": "合計 < 10" }\n'],
  ])('reads %s as UTF-8 without interpreting markup or rewriting fields', async (ext, text) => {
    await expect(extractStudyDocument(new File(['\uFEFF', text], 'notes.' + ext))).resolves.toBe(text);
  });

  it('checks the file cap before reading and rejects binary, invalid UTF-8, empty and unsupported files', async () => {
    const large = new File([new Uint8Array(8 * 1024 * 1024 + 1)], 'large.pdf');
    const read = vi.spyOn(large, 'arrayBuffer');
    await expect(extractStudyDocument(large)).rejects.toThrow('8 MiB');
    expect(read).not.toHaveBeenCalled();
    await expect(extractStudyDocument(new File(['a\0b'], 'a.md'))).rejects.toThrow('binary');
    await expect(extractStudyDocument(new File([new Uint8Array([255])], 'a.txt'))).rejects.toThrow('UTF-8');
    await expect(extractStudyDocument(new File(['  '], 'a.txt'))).rejects.toThrow('readable');
    await expect(extractStudyDocument(new File(['a'], 'notes.docx'))).rejects.toThrow('Choose Markdown');
  });

  it('counts UTF-8 bytes in extracted and edited text, excluding only a leading BOM', async () => {
    const full = 'é'.repeat(48 * 1024);
    expect(documentTextError(full)).toBeNull();
    await expect(extractStudyDocument(new File(['\uFEFF', full], 'a.csv'))).resolves.toBe(full);
    expect(documentTextError(full + 'a')).toContain('96 KiB');
    await expect(extractStudyDocument(new File([full + 'a'], 'a.csv'))).rejects.toThrow('96 KiB');
    const oversize = new File([full, 'more'], 'a.txt');
    const read = vi.spyOn(oversize, 'arrayBuffer');
    await expect(extractStudyDocument(oversize)).rejects.toThrow('96 KiB');
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses invisible characters in filenames and past the old text limit, and excessive escaped markup', async () => {
    await expect(extractStudyDocument(new File(['{}'], 'notes\u202e.json'))).rejects.toThrow('plain filename');
    await expect(extractStudyDocument(new File(['x'.repeat(66_142), '\u200b'], 'notes.txt'))).rejects.toThrow(
      'Unicode'
    );
    await expect(extractStudyDocument(new File(['<'.repeat(22_000)], 'notes.md'))).rejects.toThrow('shorter excerpt');
  });

  it('reads real PDF text locally, preserving page numbers through blank pages', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network'));
    try {
      await expect(extractStudyDocument(pdfFile('First', '', 'Third'))).resolves.toBe(
        '[Page 1]\nFirst\n\n[Page 3]\nThird'
      );
      expect(request).not.toHaveBeenCalled();
    } finally {
      request.mockRestore();
    }
  });

  it('counts PDF page labels toward the same 96 KiB text limit', async () => {
    // Keep every glyph inside the page bounds so the text is actually selectable.
    const page = Array<string>(50).fill('A'.repeat(80)).join('\n');
    const pages = Array<string>(24).fill(page);
    const prefix = pages.map((text, i) => `[Page ${i + 1}]\n${text}\n\n`).join('') + '[Page 25]\n';
    const tail = page.slice(0, 96 * 1024 - prefix.length);
    const full = await extractStudyDocument(pdfFile(...pages, tail));
    expect(full).toHaveLength(96 * 1024);
    expect(full).toBe(prefix + tail);
    await expect(extractStudyDocument(pdfFile(...pages, tail + 'B'))).rejects.toThrow('96 KiB');
  });

  it('refuses broken PDFs, scans and excessive page counts', async () => {
    await expect(extractStudyDocument(new File(['bad'], 'a.pdf'))).rejects.toThrow('Unable to read');
    await expect(extractStudyDocument(pdfFile(''))).rejects.toThrow('OCR');
    await expect(extractStudyDocument(pdfFile(...Array<string>(MAX_DOCUMENT_PAGES + 1).fill('x')))).rejects.toThrow(
      'pages'
    );
  });
});
