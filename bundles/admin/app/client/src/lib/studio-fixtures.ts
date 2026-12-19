type SuggestedField = { index: number; column: string; value: string };
type ShortRow = { line: number; width: number; expected: number; suggestion?: SuggestedField };
type File = { path: string; content: string };

// Only simple, unquoted synthetic tables. A width mismatch is a review hint,
// not proof that the data is wrong. Some benchmarks deliberately use bad inputs.
export function inspectFixture(file: File): ShortRow[] {
  if (!/^environment\/base\/.+\.csv$/i.test(file.path) || /"|\r(?!\n)/.test(file.content)) return [];
  const [header, ...rows] = file.content.split(/\r?\n/).map((line) => line.split(','));
  const expected = header.length;
  if (expected < 2 || expected > 128 || header.some((h) => !h.trim()) || new Set(header).size !== expected) return [];
  const full = rows.filter((r) => r.length === expected);
  const columns = header.map((_, index) => {
    const counts = new Map<string, number>();
    for (const row of full) counts.set(row[index], (counts.get(row[index]) ?? 0) + 1);
    return counts;
  });
  const options: SuggestedField[] = [];
  if (full.length >= 4) {
    for (const [index, counts] of columns.entries()) {
      if (
        index + 2 >= expected ||
        counts.size < 2 ||
        counts.size > 8 ||
        ![...counts.keys()].every((v) => /^[A-Za-z][A-Za-z0-9_-]{0,23}$/.test(v)) ||
        // Only suggest values for familiar category columns. A novel
        // header can represent a policy, identity or authorization field.
        !/^(?:kind|category|service|channel|movement|product_type|item_type)$/i.test(header[index])
      )
        continue;
      const majority = [...counts].find(([, count]) => count > full.length / 2);
      if (majority) options.push({ index, column: header[index], value: majority[0] });
    }
  }
  const issues: ShortRow[] = [];
  for (const [n, row] of rows.entries()) {
    if (row.length === expected || (row.length === 1 && row[0] === '')) continue;
    // Require a single gap with two shifted fields matching the next two
    // columns. Never infer an identifier or replace an existing value.
    const matches =
      row.length + 1 === expected
        ? options.filter(
            ({ index: i }) =>
              row[i] &&
              row[i + 1] &&
              !columns[i].has(row[i]) &&
              columns[i + 1].has(row[i]) &&
              columns[i + 2].has(row[i + 1])
          )
        : [];
    issues.push({ line: n + 2, width: row.length, expected, ...(matches.length === 1 && { suggestion: matches[0] }) });
  }
  return issues;
}

export function suggestedFixture(file: File): string {
  const lines = file.content.split('\n');
  for (const issue of inspectFixture(file)) {
    if (!issue.suggestion) continue;
    const cells = lines[issue.line - 1].split(',');
    cells.splice(issue.suggestion.index, 0, issue.suggestion.value);
    lines[issue.line - 1] = cells.join(',');
  }
  return lines.join('\n');
}
