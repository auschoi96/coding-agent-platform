import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { AssistantMarkdown } from '@/components/AssistantMarkdown';
import { interviewQuestion } from '@/lib/interview-question';

it('renders formatted replies while keeping model-supplied HTML and external resources inert', () => {
  const text = [
    '### Try this',
    '- **Correctness**',
    '- *Cost*',
    '',
    '1. Run `tests`',
    '',
    '[Review](/changes/example) [External](https://example.org) ![example](https://example.org/image.png)',
    '',
    '<button>Save</button>',
  ].join('\n');
  const html = renderToStaticMarkup(<AssistantMarkdown text={text} />);
  expect(html).toMatch(/<h\d[^>]*>Try this/);
  expect(html).toContain('<strong>Correctness</strong>');
  expect(html).toContain('<em>Cost</em>');
  expect(html).toMatch(/<ul .*<ol .*<code .*tests<\/code>/s);
  expect(html).toContain('href="/changes/example"');
  expect(html).not.toMatch(/<button|<img|href="https/);
  expect(html).toContain('&lt;button&gt;Save&lt;/button&gt;');
});

it('recognizes a standalone question and leaves examples and ambiguous replies alone', () => {
  expect(interviewQuestion('**What result would you accept?**')).toMatchObject({
    question: 'What result would you accept?',
    details: '',
  });
  expect(interviewQuestion('What task should we use?\n\nOne is enough.')).toMatchObject({ details: 'One is enough.' });
  for (const text of [
    '> Question?',
    '    Question?',
    '- Question?',
    'What? Why?',
    'No data yet.',
    '| Example |\n| --- |\n| Question? |',
  ]) {
    expect(interviewQuestion(text)).toBeNull();
  }
});
