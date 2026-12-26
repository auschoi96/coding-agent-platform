import type { ProtectedAnswer } from '../../shared/study-types';
import { sha256Hex } from '../input-edits';

export function questionInstruction(prompt: string, q: ProtectedAnswer) {
  const type =
    q.answer_type === 'number'
      ? 'a JSON number rounded to ' + q.decimals + ' decimal places'
      : q.answer_type === 'integer'
        ? 'a JSON integer'
        : 'a nonempty JSON string';
  return [
    prompt,
    'Use the assigned catalog only. Read /tmp/studio-source.json for its name. Use the available read-only Ontology search or asset information tool to find relevant sources, then query the assigned data with python3 query.py followed by a quoted SELECT statement. Use the built-in access. Do not inspect credentials or other catalogs.',
    'Write /app/answer.json as one JSON object with exactly two fields. Set question_id to ' +
      JSON.stringify(q.question_id) +
      ' and answer to ' +
      type +
      '. Use the units in the question without appending unit text. If evidence is unavailable do not guess.',
  ].join('\n\n');
}

export function questionMetadata(q: ProtectedAnswer) {
  return [
    'studio_answer_id = ' + JSON.stringify(q.question_id),
    'studio_answer_type = ' + JSON.stringify(q.answer_type),
    'studio_answer_decimals = ' + q.decimals,
    'studio_answer_source_digest = ' + JSON.stringify(q.source_digest),
  ];
}

// All imports use the same numbered slugs and metric. Bind each one to
// the exact delivered instructions as well as the public scoring contract.
function digest(lines: string[], instructionHash: string) {
  // The saved comparison predates the explicit checksum label in task.toml.
  // Preserve that public identity while requiring the new label on disk.
  const original = lines.map((line) => line.replace(/^studio_answer_source_digest = /, 'studio_answer_source = '));
  return sha256Hex(JSON.stringify([original, instructionHash]));
}

export function questionDigest(prompt: string, q: ProtectedAnswer) {
  return digest(questionMetadata(q), sha256Hex(questionInstruction(prompt, q)));
}

// Reuse the verified INPUTS hash. No extra file read per case. An absent
// contract is different from a malformed or incomplete contract.
export function installedQuestionDigest(toml: string, instructionHash?: string) {
  const markers = toml.split(/\r?\n/).filter((line) => /^\s*(?:metadata\s*\.\s*)?["']?studio_answer_/.test(line));
  if (!markers.length) return undefined;
  const metadata = toml.split(/^\[metadata\]\r?$/m);
  if (
    metadata.length !== 2 ||
    markers.length !== 4 ||
    !markers[3].startsWith('studio_answer_source_digest = ') ||
    !instructionHash
  )
    return null;
  const fields = metadata[1].split(/^[ \t]*\[/m, 1)[0].split(/\r?\n/);
  if (!markers.every((marker) => fields.includes(marker))) return null;
  return digest(markers, instructionHash);
}
