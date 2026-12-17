// Studio owns the task namespace. Use the same readable study ID already
// exposed by the suite name. Keep identifiers stable across revisions.
function checkedHash(hash: string) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid study identifier digest.');
  return hash.slice(0, 32);
}

export function legacyStudioTaskRepo(hash: string) {
  return 'study-' + checkedHash(hash);
}

// The proof service independently verifies a rehydrated package and its
// checksum. The journal binds that checksum to the actual study and owner.
export function isStudioTaskRepo(repo: string) {
  if (/^study-[a-f0-9]{32}$/.test(repo)) return true;
  if (/^studio-[a-z0-9][a-z0-9_-]{0,47}$/.test(repo)) return !repo.includes('--') && !repo.endsWith('-');
  const numeric = /^studyref-(0|[1-9][0-9]{0,38})$/.exec(repo);
  return !!numeric && BigInt(numeric[1]) <= BigInt('0xffffffffffffffffffffffffffffffff');
}

export function studioTaskRepo(studyId: string, hash: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(studyId)) throw new Error('Invalid study ID.');
  const prefix = checkedHash(hash);
  // The upload normalizer collapses repeated hyphens and trims trailing
  // hyphens. A separate 128-bit numeric namespace avoids ambiguous aliases.
  if (studyId.length > 48 || studyId.includes('--') || studyId.endsWith('-'))
    return 'studyref-' + BigInt('0x' + prefix).toString(10);
  return 'studio-' + studyId;
}
