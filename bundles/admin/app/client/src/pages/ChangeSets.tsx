import { Link } from 'react-router';
import { Badge, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { DataState, Failed, PageHeader, Panel, StatusBadge } from '@/components/ui';
import { useJson } from '@/lib/kit';
import { STATUS, short } from '@/lib/changes';
import type { ChangeList } from '@/lib/types';

export function ChangeSetsPage() {
  const { data, loading, error, nextAction } = useJson<ChangeList>('/api/cc/change-sets');
  return (
    <div className="space-y-5">
      <PageHeader
        title="Change sets"
        description="Review drafted kit changes, inspect their stage-by-stage plans, approve envelopes, and apply them."
      />
      {data?.problem && <Failed error={data.problem} nextAction={data.problemNextAction} />}
      <Panel
        title="Change sets drafted for this environment"
        description="The kit-admin agent drafts them. Open one to plan it, read its plan, approve it and apply it: an approval is yours, inserted as you"
        source="cap_ops/changes and the approvals table, read as you; cap-deploy's runs, read as the command center"
        flush
      >
        <DataState
          data={data?.changes}
          loading={loading}
          error={error}
          nextAction={nextAction}
          empty="No change set drafted yet: ask the kit-admin agent for one."
        >
          {(changes) => (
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
        </DataState>
      </Panel>
    </div>
  );
}
