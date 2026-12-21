import type { SyntaxNode } from '@lezer/common';
import { parser } from '@lezer/python';

function* statements(body: SyntaxNode): Generator<SyntaxNode> {
  for (let node = body.firstChild; node; node = node.nextSibling) {
    if (node.name === 'StatementGroup') yield* statements(node);
    else if (![':', ';', 'Comment'].includes(node.name)) yield node;
  }
}

// Python binds the last definition of each name in the module or class.
// Inspect only direct members. An example string or nested helper is inert.
function definitions(body: SyntaxNode, type: 'ClassDefinition' | 'FunctionDefinition', source: string) {
  const members = new Map<string, SyntaxNode>();
  for (const statement of statements(body)) {
    const node = statement.name === 'DecoratedStatement' ? statement.getChild(type) : statement;
    if (node?.name !== type) continue;
    const name = node.getChild('VariableName');
    const block = node.getChild('Body');
    if (name && block) members.set(source.slice(name.from, name.to), block);
  }
  return members;
}

function ungroup(expression: SyntaxNode | null) {
  while (expression?.name === 'ParenthesizedExpression') {
    expression = expression.firstChild?.nextSibling ?? null;
    while (expression?.name === 'Comment') expression = expression.nextSibling;
  }
  return expression;
}

function alwaysMissing(body: SyntaxNode, source: string) {
  for (const statement of statements(body)) {
    if (statement.name === 'RaiseStatement') {
      // Examine only the raised expression, never its arguments or "from" cause.
      let target = ungroup(statement.firstChild?.nextSibling ?? null);
      if (target?.name === 'CallExpression') target = ungroup(target.firstChild);
      if (!target || (target.name !== 'VariableName' && target.name !== 'MemberExpression')) return false;
      return /^(?:cap_observation\s*\.\s*)?MissingObservation$/.test(source.slice(target.from, target.to));
    }
    // Skip all straight-line setup, including annotations and augmented
    // assignments. A preceding compound statement can contain a valid return
    // or catch a raise, so leave those cases to the actual reference proof.
    if (
      statement.type.isError ||
      statement.getChild('Body') ||
      ['ReturnStatement', 'YieldStatement', 'BreakStatement', 'ContinueStatement'].includes(statement.name)
    )
      return false;
  }
  return false;
}

/** Conservative preflight for straight-line missing observations in mapped
 * tests. Parse the bounded module as text, without importing or running it. */
export function hasUnobservableCheck(tests: string, ids: readonly string[]): boolean {
  if (!ids.length || !tests.includes('MissingObservation')) return false;
  const source = tests.replace(/\r\n?/g, '\n');
  const classes = definitions(parser.parse(source).topNode, 'ClassDefinition', source);
  const mapped = new Set(ids);
  for (const [name, body] of classes) {
    for (const [method, block] of definitions(body, 'FunctionDefinition', source)) {
      if (
        method.startsWith('test_') &&
        mapped.has('checks.test_task.' + name + '.' + method) &&
        alwaysMissing(block, source)
      )
        return true;
    }
  }
  return false;
}
