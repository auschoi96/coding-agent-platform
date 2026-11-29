import { Link } from 'react-router';
import { Badge, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { DataState, Failed, Panel, StatusBadge } from '@/components/ui';
import { useJson } from '@/lib/kit';
import { STATUS, short } from '@/lib/changes';
import type { ChangeList } from '@/lib/types';

export function ChangeSetsPage() {
  const { data, loading, error } = useJson<ChangeList>('/api/cc/change-sets');
  return (
    <div className="space-y-4">
      {data?.problem && <Failed error={data.problem} />}
      <Panel
        title="Change sets drafted for this environment"
        description="The kit-admin agent drafts them. Open one to plan it, read its plan, approve it and apply it: an approval is yours, inserted as you"
        source="cap_ops/changes and the approvals table, read as you; cap-deploy's runs, read as the command center"
      >
        <DataState
          data={data?.changes}
          loading={loading}
          error={error}
          empty="No change set drafted yet: ask the kit-admin agent for one."
        >
          {(changes) => (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Change</TableHead>
                  <TableHead>Note</TableHead>
                  <TableHead>From → to</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Detail</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {changes.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell className="font-medium">
                      <Link
                        to={`/change-sets/${encodeURIComponent(c.id)}`}
                        className="text-primary underline underline-offset-4"
                      >
                        {c.id}
                      </Link>
                    </TableCell>
                    <TableCell className="max-w-xs break-words">{c.note || '—'}</TableCell>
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
                    <TableCell className="max-w-md break-words text-sm">{c.detail}</TableCell>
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
