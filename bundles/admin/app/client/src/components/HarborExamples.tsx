import { useRef, useState } from 'react';
import { Button, Card, Empty, EmptyTitle, Input } from '@databricks/appkit-ui/react';
import { ExternalLink, Search } from 'lucide-react';

const examples = [
  {
    title: 'Skill2Env',
    href: 'https://hub.harborframework.com/orgs/skill2env/datasets/skill2env',
    topic: 'Skill environment',
    question: 'Can our agent use a skill to rebuild our weekly report on a clean machine?',
    check: 'Start without a required package. Compare the generated report with a verified copy.',
    metric: 'Successful rebuild rate',
  },
  {
    title: 'SkillsBench',
    href: 'https://hub.harborframework.com/orgs/benchflow/datasets/skillsbench',
    topic: 'Skills and SEC reporting',
    question: 'Can our agent extract the right figures from an amended SEC filing?',
    check: 'Give the skill both versions. Check each figure and citation against a reviewer’s answer key.',
    metric: 'Figure and citation accuracy',
  },
  {
    title: 'Atlas Finance',
    href: 'https://hub.harborframework.com/orgs/handshake-ai/datasets/atlas-finance',
    topic: 'Finance · External judge',
    question: 'Can our agent reconcile our month-end balances?',
    check: 'Include a reversed payment. Use a separate ledger calculation to verify the balance.',
    metric: 'Absolute balance error',
  },
  {
    title: 'DABstep',
    href: 'https://hub.harborframework.com/orgs/adyen/datasets/dabstep',
    topic: 'Data analysis',
    question: 'Can our agent calculate our payment approval rate without double counting?',
    check: 'Include retries for declined payments. Compare the rate with a hand count of unique payments.',
    metric: 'Approval rate error in percentage points',
  },
  {
    title: 'HIL-Bench SQL Ask Human',
    href: 'https://hub.harborframework.com/orgs/scale-ai/datasets/hil-bench-sql-ask-human',
    topic: 'Clarification',
    question: 'Does our agent know when to clarify a sales request before writing SQL?',
    check:
      'Compare “May sales” with “sales invoiced in May”. Expect a question only for the first. Verify both totals against approved answers.',
    metric: 'Clarification accuracy',
  },
  {
    title: 'BIRD Mini-Dev',
    href: 'https://hub.harborframework.com/orgs/birdsql/datasets/bird-mini-dev',
    topic: 'SQL',
    question: 'Does our agent’s SQL count each order exactly once?',
    check:
      'Include orders with multiple line items. Compare the returned IDs with a hand-checked list and flag repeats.',
    metric: 'Exact result match rate',
  },
];

function studioPrompt({ title, question, metric, check }: (typeof examples)[number]) {
  return (
    `${question} Use ${title} only as inspiration for our benchmark. ` +
    `Ask me one question at a time about the business outcome, realistic counterexamples, ` +
    `a threshold for “${metric}” and independent checks. ` +
    `${check} Treat missing evidence as unknown.`
  );
}

export function HarborExamples({ onAdapt }: { onAdapt: (prompt: string) => void }) {
  const searchInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const terms = query
    .toLowerCase()
    .trim()
    .split(/[\s-]+/);
  const matches = examples.filter(({ title, topic, question, check, metric }) => {
    const text = [title, topic, question, check, metric].join(' ').toLowerCase();
    return terms.every((term) => text.includes(term));
  });

  return (
    <section className="space-y-4 text-sm" aria-label="Harbor examples">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold tracking-tight">Which question fits your work?</h2>
        <p className="text-muted-foreground">
          <strong className="font-medium text-foreground">Public references only.</strong> These Harbor Hub examples
          don’t measure your agent. Choose <strong className="font-medium text-foreground">Adapt in Studio</strong> to
          review a draft message. Nothing is sent, imported or run.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-full max-w-sm">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            ref={searchInput}
            type="search"
            aria-label="Search Harbor examples"
            placeholder="Search by dataset, task or metric"
            className="bg-card pl-8"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <span role="status" className="text-xs text-muted-foreground">
          {matches.length} of {examples.length} examples
        </span>
      </div>
      {matches.length === 0 ? (
        <Empty className="gap-3 rounded-xl border bg-card py-6">
          <EmptyTitle className="text-sm">No examples match your search</EmptyTitle>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setQuery('');
              searchInput.current?.focus();
            }}
          >
            Clear search
          </Button>
        </Empty>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {matches.map((example) => (
            <Card key={example.href} className="min-w-0 gap-3 p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium">
                <span className="text-muted-foreground">{example.topic}</span>
                <a
                  className="inline-flex items-center gap-1 text-link underline-offset-4 hover:underline"
                  href={example.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${example.title} on Harbor Hub (opens in a new tab)`}
                >
                  {example.title}
                  <ExternalLink aria-hidden="true" className="size-3.5" />
                </a>
              </div>
              <div className="space-y-1">
                <h3 className="text-base font-semibold leading-snug">{example.question}</h3>
                <p className="text-muted-foreground">{example.check}</p>
              </div>
              <div className="mt-auto flex flex-wrap items-center justify-between gap-3 border-t border-rule pt-3">
                <dl className="grow basis-44">
                  <dt className="text-xs text-muted-foreground">Suggested metric</dt>
                  <dd className="font-medium">{example.metric}</dd>
                </dl>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={`Adapt in Studio using ${example.title}`}
                  onClick={() => onAdapt(studioPrompt(example))}
                >
                  Adapt in Studio
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}
    </section>
  );
}
