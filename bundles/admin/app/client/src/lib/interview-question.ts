import { Marked } from 'marked';

const parser = new Marked({ gfm: true });

// Keep the transcript intact. Only move a standalone question to the composer.
// An example inside a table, code block or quote is not a prompt.
export function interviewQuestion(text: string, intake = false) {
  try {
    const blocks = parser.lexer(text).filter((t) => t.type !== 'space');
    for (const block of [blocks.at(-1), blocks[0]]) {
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
      const details = blocks
        .filter((b) => b !== block)
        .map((b) => b.raw.trim())
        .join('\n\n');
      return { question, details, placeholder };
    }
  } catch {
    // Fall back to a normal message for unrecognized formatting.
  }
  return null;
}
