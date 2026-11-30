import { Link } from 'react-router';
import { Badge, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { Failed, Loading, Nothing, PageHeader, Panel, StatusBadge } from '@/components/ui';
import { useJson } from '@/lib/kit';
import { STATUS, short } from '@/lib/changes';
import type { ChangeList } from '@/lib/types';

export function ChangeSetsPage() {
  const { data, loading, error, nextAction } = useJson<ChangeList>('/api/cc/change-sets');
  const changes = data?.changes;
  return (
    <div className="space-y-5">
      <PageHeader
        title="Change sets"
        description="Review drafted kit changes, inspect their stage-by-stage plans, approve envelopes, and apply them."
      />
      {data?.problem && <Failed error={data.problem} nextAction={data.problemNextAction} />}
      <Panel
        title="Change sets drafted for this environment"
        description="Draft changes from Benchmarks (Adopt), Evals (Promote Baseline), or the kit-admin skill in your coding agent. Open a change set to plan it, read its plain-language summary, approve it, and apply it: an approval is yours, inserted as you."
        source="cap_ops/changes and the approvals table, read as you; cap-deploy's runs, read as the command center"
        flush
      >
        {error ? (
          <div className="p-4">
            <Failed error={error} nextAction={nextAction} />
          </div>
        ) : loading || !changes ? (
          <div className="p-4">
            <Loading />
          </div>
        ) : changes.length === 0 ? (
          <Nothing title="No change sets drafted yet">
            <div className="mt-2 space-y-1.5 text-left text-xs text-muted-foreground">
              <p>Start a change set from the app or your coding agent:</p>
              <ul className="list-disc pl-5 space-y-1">
                <li>
                  Adopt a proved benchmark task from{' '}
                  <Link to="/benchmarks" className="text-primary underline underline-offset-4 hover:text-primary/80">
                    Benchmarks
                  </Link>{' '}
                  (Step 5: Draft change).
                </li>
                <li>
                  Accept an eval run as the new baseline from{' '}
                  <Link to="/evals" className="text-primary underline underline-offset-4 hover:text-primary/80">
                    Evals
                  </Link>{' '}
                  (Promote Baseline).
                </li>
                <li>
                  For model, policy, or other kit config changes, run the{' '}
                  <span className="font-mono text-foreground">kit-admin</span> skill in your coding agent (see{' '}
                  <span className="font-mono text-foreground">docs/admin-playbook.md</span>).
                </li>
              </ul>
            </div>
          </Nothing>
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/35 hover:bg-muted/35">
                <TableHead className="pl-4">Change</TableHead>
                <TableHead>Note</TableHead>
                <TableHead>From → to</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="pr-4">Detail</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {changes.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="pl-4 font-mono text-xs font-semibold">
                    <Link
                      to={`/change-sets/${encodeURIComponent(c.id)}`}
                      className="text-primary underline underline-offset-4 hover:text-primary/80"
                    >
                      {c.id}
                    </Link>
                  </TableCell>
                  <TableCell className="max-w-xs whitespace-normal break-words">{c.note || '—'}</TableCell>
                  <TableCell className="font-mono text-xs whitespace-nowrap">
                    {short(c.base.inputs)} → {short(c.tree.inputs)}
                    {c.upgrade && (
                      <Badge variant="outline" className="ml-2">
                        release {short(c.tree.release)}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <StatusBadge tone={STATUS[c.status].tone}>{STATUS[c.status].label}</StatusBadge>
                  </TableCell>
                  <TableCell className="pr-4 max-w-md whitespace-normal break-words text-sm text-muted-foreground">
                    <div>{c.detail}</div>
                    {c.nextAction && (
                      <div className="mt-1 text-xs text-foreground">
                        <span className="font-medium">Next step:</span> {c.nextAction}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>
    </div>
  );
}
