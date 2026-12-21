// Keep indentation and statement boundaries. Hide comments, quoted text and
// bracket contents (including continued lines) so examples cannot become code.
function outline(source: string): string {
  let code = '';
  let depth = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '#') {
      const end = source.indexOf('\n', i);
      if (end < 0) break;
      i = end - 1;
    } else if (ch === '"' || ch === "'") {
      const quote = source.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length;
      while (i < source.length && !source.startsWith(quote, i)) {
        if (quote.length === 1 && source[i] === '\n') return '';
        i += source[i] === '\\' ? 2 : 1;
      }
      if (i >= source.length) return '';
      i += quote.length - 1;
      if (!depth) code += '""';
    } else if (source.startsWith('\\\n', i)) {
      i++;
    } else if ('([{'.includes(ch)) {
      if (depth++ === 0) code += ch;
    } else if (')]}'.includes(ch)) {
      if (--depth < 0) return '';
      if (!depth) code += ch;
    } else if (!depth) code += ch;
  }
  return depth ? '' : code;
}

const missing = /^raise\s+(?:cap_observation\s*\.\s*)?MissingObservation(?:\s*\(\))?$/;
const setup = /^(?:pass$|\.\.\.$|[ru]?""$|(?:from|import)\s+|\w+\s*=(?!=))/;

/** Catch straight-line placeholders in mapped Studio tests. Leave branches,
 * helpers and other ambiguous bodies to Harbor's reference proof. */
export function hasUnobservableCheck(tests: string, ids: readonly string[]): boolean {
  if (!ids.length || !tests.includes('MissingObservation')) return false;
  const mapped = new Map<string, Set<string>>();
  for (const id of ids) {
    const match = /^checks\.test_task\.(\w+)\.(test_\w+)$/.exec(id);
    if (!match) continue;
    const [, suite, method] = match;
    const names = mapped.get(suite) ?? new Set<string>();
    names.add(method);
    mapped.set(suite, names);
  }

  let methods: Set<string> | undefined;
  let moduleIndent: number | undefined;
  let memberIndent: number | undefined;
  let checking = false;
  for (const line of outline(tests.replace(/\r\n?/g, '\n')).split('\n')) {
    let body = line.trimStart();
    if (!body) continue;
    const indent = line.length - body.length;
    body = body.trimEnd();
    moduleIndent ??= indent;
    if (indent === moduleIndent) {
      const suite = /^class\s+(\w+)\s*(?:\(\)\s*)?:$/.exec(body);
      methods = suite ? mapped.get(suite[1]) : undefined;
      memberIndent = undefined;
      checking = false;
      continue;
    }
    if (!methods) continue;
    memberIndent ??= indent;
    if (indent === memberIndent) {
      const method = /^def\s+(test_\w+)\s*\(\)\s*(?:->\s*None\s*)?:/.exec(body);
      checking = !!method && methods.has(method[1]);
      if (method) body = body.slice(method[0].length);
    }
    if (!checking) continue;
    for (const part of body.split(';')) {
      const statement = part.trim();
      if (!statement || setup.test(statement)) continue;
      if (missing.test(statement)) return true;
      checking = false;
      break;
    }
  }
  return false;
}
