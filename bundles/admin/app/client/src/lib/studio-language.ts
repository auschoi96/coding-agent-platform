// System guidance only. Never rewrite user input, proof data or files.
const subjects = [
  'your study',
  'the work to evaluate',
  'the goal',
  'the success criteria',
  'the checks',
  'the scenarios',
  'the evaluation environment',
  'the run setup',
  'benchmark verification',
  'the evaluation',
  'the results',
];

export function studioText(text: string): string {
  return text
    .replace(
      /\(?\bsteps?\s*(?:#?\d+)(?:\s*(?:-|–|—|to|through|of|and|,)\s*\d+)*\b\)?/gi,
      (segment) => subjects[Number(segment.match(/\d+/)?.[0])] ?? 'the study'
    )
    .replace(/\b(?:step|stage)[ _-]?\d+\b/gi, 'this part of the study')
    .replace(/\bHarbor job\b/gi, 'evaluation runner')
    .replace(/\bcandidate arms?\b/gi, 'proposed setup')
    .replace(/\barms_plan\b/g, 'run setup')
    .replace(/\bvalue card\b/gi, 'success criteria')
    .replace(/\bclaims matrix\b/gi, 'scenario coverage')
    .replace(/\b(?:study lock|stage 2 pre-registration)\b/gi, 'approved setup')
    .replace(/\b(?:in|at|for) the the\b/gi, (match) => match.replace(' the the', ' the'))
    .trim();
}
