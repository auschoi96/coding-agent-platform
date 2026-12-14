import { Fragment, memo, type ReactNode } from 'react';
import { Marked, type MarkedToken, type Token, type Tokens } from 'marked';
import { safeRelativeChangeUrl } from '@/lib/assistant';

// Parse GFM, but build only presentation elements. Model text cannot create
// controls, load images, render raw HTML, or supply arbitrary navigation.
const parser = new Marked({ gfm: true, breaks: true });

function inline(tokens: Token[]): ReactNode {
  // No custom extensions are registered with this lexer.
  return (tokens as MarkedToken[]).map((token, i) => <Fragment key={i}>{renderToken(token)}</Fragment>);
}

function tableCells(cells: Tokens.TableCell[]) {
  return cells.map((cell, i) => {
    const Cell = cell.header ? 'th' : 'td';
    return (
      <Cell
        key={i}
        scope={cell.header ? 'col' : undefined}
        className="border-b border-border px-3 py-2 text-left align-top"
      >
        {inline(cell.tokens)}
      </Cell>
    );
  });
}

function renderToken(token: MarkedToken): ReactNode {
  switch (token.type) {
    case 'space':
    case 'def':
      return null;
    case 'paragraph':
      return <p>{inline(token.tokens)}</p>;
    case 'heading': {
      const Heading = token.depth < 3 ? 'h3' : 'h4';
      return <Heading className="font-semibold leading-snug">{inline(token.tokens)}</Heading>;
    }
    case 'strong':
      return <strong>{inline(token.tokens)}</strong>;
    case 'em':
      return <em>{inline(token.tokens)}</em>;
    case 'del':
      return <del>{inline(token.tokens)}</del>;
    case 'blockquote':
      return <blockquote className="space-y-2 border-l-2 border-border pl-3">{inline(token.tokens)}</blockquote>;
    case 'hr':
      return <hr className="border-border" />;
    case 'br':
      return <br />;
    case 'code':
      return (
        <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 text-xs">
          <code>{token.text}</code>
        </pre>
      );
    case 'codespan':
      return <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]">{token.text}</code>;
    case 'list': {
      const items = inline(token.items);
      return token.ordered ? (
        <ol className="list-decimal space-y-1 pl-5" start={token.start === '' ? 1 : token.start}>
          {items}
        </ol>
      ) : (
        <ul className="list-disc space-y-1 pl-5">{items}</ul>
      );
    }
    case 'list_item':
      return <li>{inline(token.tokens)}</li>;
    case 'checkbox':
      return token.checked ? '☑ ' : '☐ ';
    case 'table':
      return (
        <div className="max-w-full overflow-x-auto rounded-lg border border-border">
          <table className="w-full min-w-[20rem] text-[0.93em]">
            <thead className="bg-muted">
              <tr>{tableCells(token.header)}</tr>
            </thead>
            <tbody>
              {token.rows.map((cells, i) => (
                <tr key={i}>{tableCells(cells)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'link': {
      const href = safeRelativeChangeUrl(token.href);
      if (href)
        return (
          <a className="text-link underline" href={href}>
            {inline(token.tokens)}
          </a>
        );
      return (
        <>
          {inline(token.tokens)}
          {token.href !== token.text && /^https:\/\//i.test(token.href) && (
            <span className="break-all text-muted-foreground"> ({token.href})</span>
          )}
        </>
      );
    }
    case 'image':
      return token.text;
    case 'text':
      return token.tokens ? inline(token.tokens) : token.text;
    case 'html':
    case 'escape':
      return token.text;
    default:
      return null;
  }
}

export const AssistantMarkdown = memo(function AssistantMarkdown({ text }: { text: string }) {
  let content: ReactNode;
  try {
    content = inline(parser.lexer(text));
  } catch {
    // A malformed response should never keep the user from replying.
    content = <span className="whitespace-pre-wrap">{text}</span>;
  }
  return <div className="min-w-0 space-y-3 leading-relaxed [overflow-wrap:anywhere]">{content}</div>;
});
