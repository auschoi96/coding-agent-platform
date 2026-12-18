import { useRef, useState } from 'react';
import { Button, Card, Empty, EmptyTitle, Input } from '@databricks/appkit-ui/react';
import { ArrowLeft, ExternalLink, Search } from 'lucide-react';
import { benchmarkPatterns, benchmarkPrompt } from '../../../shared/benchmark-patterns';

type Props = {
  onAdapt: (prompt: string) => void;
  onBack?: () => void;
  keepGoal?: boolean;
};

export function HarborExamples({ onAdapt, onBack, keepGoal = false }: Props) {
  const searchInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const terms = query
    .toLowerCase()
    .trim()
    .split(/[\s-]+/);
  const matches = benchmarkPatterns.filter(({ title, topic, question, check, metric, method, contract, cases }) => {
    const text = [title, topic, question, check, metric, method, contract, ...cases].join(' ').toLowerCase();
    return terms.every((term) => text.includes(term));
  });

  return (
    <section
      className="space-y-4 text-sm"
      aria-label="Harbor examples"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && onBack && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (query) setQuery('');
          else onBack();
        }
      }}
    >
      {onBack && (
        <Button type="button" variant="ghost" size="sm" onClick={onBack} data-testid="studio-examples-back">
          <ArrowLeft aria-hidden="true" className="size-4" /> Back to Studio
        </Button>
      )}
      <div className="space-y-1">
        <h2 className="text-xl font-semibold tracking-tight">Which question fits your work?</h2>
        <p className="max-w-3xl text-muted-foreground">
          {keepGoal
            ? 'I’ll keep your draft and add the testing method you choose.'
            : 'Choose a testing method inspired by Harbor Hub. I’ll adapt it to your work and your success criteria.'}
        </p>
        <p className="text-xs text-muted-foreground">
          <strong className="font-medium text-foreground">Public references only.</strong> You can edit the message
          before sending. Nothing is sent, imported or run.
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
            autoFocus={Boolean(onBack)}
            type="search"
            aria-label="Search Harbor examples"
            placeholder="Search by dataset, task or metric"
            className="bg-card pl-8"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <span role="status" className="text-xs text-muted-foreground">
          {matches.length} of {benchmarkPatterns.length} examples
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
            <Card key={example.id} className="min-w-0 gap-3 p-4 shadow-xs">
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
              <details className="text-sm">
                <summary className="cursor-pointer text-link">Preview cases and checks</summary>
                <div className="mt-2 space-y-3 rounded-md bg-muted/50 p-3">
                  <p>{example.method}</p>
                  <p>{example.contract}</p>
                  <dl className="space-y-2">
                    {example.cases.map((goal, i) => (
                      <div key={goal}>
                        <dt className="text-xs font-semibold">
                          {['Typical case', 'Counterexample', 'Held-out case'][i]}
                        </dt>
                        <dd>{goal}</dd>
                      </div>
                    ))}
                  </dl>
                  <div>
                    <p className="text-xs font-semibold">What must pass</p>
                    <ul className="list-disc space-y-1 pl-4">
                      {example.checks.map((rule) => (
                        <li key={rule.name}>
                          {rule.description} {rule.verify}
                        </li>
                      ))}
                    </ul>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Based on {example.title} v{example.version}. {example.limit}
                  </p>
                </div>
              </details>
              <div className="mt-auto flex flex-wrap items-center justify-between gap-3 border-t border-rule pt-3">
                <dl className="grow basis-44">
                  <dt className="text-xs text-muted-foreground">Pass rule per case</dt>
                  <dd className="font-medium">{example.metric}</dd>
                </dl>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={`Adapt in Studio using ${example.title}`}
                  onClick={() => onAdapt(benchmarkPrompt(example, keepGoal))}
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
