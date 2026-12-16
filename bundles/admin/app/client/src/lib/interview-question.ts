import { Marked, type MarkedToken, type Token } from 'marked';

const parser = new Marked({ gfm: true });
const recommended = ' (Recommended)';

type InterviewQuestion = {
  question: string;
  details: string;
  placeholder: string;
  choices?: string[];
};

function plainText(tokens: Token[] | undefined) {
  return tokens?.length === 1 && tokens[0].type === 'text';
}

function answerChoices(prompt: MarkedToken | undefined, list: MarkedToken | undefined): string[] | undefined {
  if (list?.type !== 'list' || list.ordered || list.loose || list.items.length < 2 || list.items.length > 3) return;
  if (prompt?.type !== 'paragraph' && prompt?.type !== 'heading') return;
  if (prompt.tokens.length !== 1) return;
  const [inline] = prompt.tokens;
  if (inline.type !== 'text' && !(inline.type === 'strong' && plainText(inline.tokens))) return;

  const choices: string[] = [];
  for (const item of list.items) {
    // Marked wraps each tight list item's inline tokens in a block text token.
    const [body] = item.tokens;
    if (item.task || item.tokens.length !== 1 || body.type !== 'text' || !plainText(body.tokens)) return;
    let answer = item.text.trim();
    if (!choices.length) {
      if (!answer.endsWith(recommended)) return;
      answer = answer.slice(0, -recommended.length).trimEnd();
    }
    if (!/^.{1,100}$/u.test(answer) || /\(recommended\)/i.test(answer)) return;
    if (/["“”‘«»]|(?:^|\s)['’]|['’]$/.test(answer)) return;
    if (choices.includes(answer)) return;
    choices.push(answer);
  }
  return choices;
}

// Keep the transcript intact. Only move a standalone question to the composer.
// An example inside a table, code block or quote is not a prompt.
export function interviewQuestion(text: string, intake = false): InterviewQuestion | null {
  try {
    const blocks = parser.lexer(text).filter((t) => t.type !== 'space') as MarkedToken[];
    const last = blocks.at(-1);
    const choices = answerChoices(blocks.at(-2), last);
    const prompt = choices ? blocks.at(-2) : last;
    for (const block of [prompt, blocks[0]]) {
      if (block?.type !== 'paragraph' && block?.type !== 'heading') continue;
      if (typeof block.text !== 'string') continue;
      const question = block.text.trim().replace(/^(\*\*|__)(.+)\1$/, '$2');
      if (!/^[^?\n]{1,220}\?$/.test(question) || /[.!]\s/.test(question)) continue;
      const asksForTask = /\b(?:task|example of (?:your )?work)\b/i.test(question);
      const placeholder = asksForTask
        ? 'Describe one task or attach a session…'
        : /\b(?:result|success|correct|outcome)\b/i.test(question)
          ? 'Describe what a good result looks like…'
          : 'Write your reply…';

      // Older replies sometimes ask for a task and a criterion in one sentence.
      // Keep the first request verbatim and make the complete reply available.
      const first = asksForTask && question.match(/^((?:what|which)\b.+?\btask\b.*?),? and (?:what|how)\b.+\?$/i);
      if (intake && first) return { question: first[1] + '?', details: text, placeholder };
      const answers = block === prompt ? choices : undefined;
      const details = blocks
        .filter((b) => b !== block && !(answers && b === last))
        .map((b) => b.raw.trim())
        .join('\n\n');
      return { question, details, placeholder, ...(answers && { choices: answers }) };
    }
  } catch {
    // Fall back to a normal message for unrecognized formatting.
  }
  return null;
}
