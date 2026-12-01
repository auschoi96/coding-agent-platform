import { Alert, AlertDescription, AlertTitle, Badge } from '@databricks/appkit-ui/react';
import { AlertTriangle, FileText, GitCompare, Terminal } from 'lucide-react';
import {
  SKILL_ROLLOUT_CAVEATS,
  SKILL_UC_PUBLISH_NOTICE,
  type PendingDraftProposal,
} from '../../../shared/assistant-types';

export function SkillProposalDetails({ proposal }: { proposal: PendingDraftProposal }) {
  if (proposal.action !== 'draft_skill_version') {
    return null;
  }

  const overlayFiles = proposal.overlayFiles ?? [];
  const publishNotice = proposal.publishNotice ?? SKILL_UC_PUBLISH_NOTICE;
  const publishCommands = proposal.publishCommands ?? [];
  const extraCaveats = (proposal.caveats ?? SKILL_ROLLOUT_CAVEATS).filter((c) => c !== publishNotice);

  return (
    <div className="space-y-2.5 text-xs" data-testid="skill-proposal-details">
      <Alert className="border-warning/50 bg-warning/10 py-2">
        <AlertTriangle className="size-3.5 text-warning-foreground" />
        <AlertTitle className="text-xs font-semibold">{publishNotice}</AlertTitle>
        <AlertDescription className="space-y-2 text-[11px] mt-1">
          {publishCommands.length > 0 && (
            <div className="space-y-1">
              <div className="inline-flex items-center gap-1 font-medium text-foreground">
                <Terminal className="size-3" />
                <span>Separate Unity Catalog terminal publish step (run as cap-ci after apply):</span>
              </div>
              <pre
                data-testid="skill-publish-commands"
                className="overflow-x-auto rounded border border-border/70 bg-background/95 p-2 font-mono text-[10.5px] leading-relaxed text-foreground whitespace-pre"
              >
                {publishCommands.join('\n')}
              </pre>
            </div>
          )}
          {extraCaveats.length > 0 && (
            <ul className="list-disc pl-4 space-y-1 text-muted-foreground">
              {extraCaveats.map((caveat) => (
                <li key={caveat}>{caveat}</li>
              ))}
            </ul>
          )}
        </AlertDescription>
      </Alert>

      {proposal.previousVersionDiff && (
        <div className="rounded border border-border/70 bg-background/95 overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-2.5 py-1.5 text-[10.5px] font-medium text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <GitCompare className="size-3.5 text-primary" />
              <span>Diff against latest existing version (v{proposal.previousVersionDiff.baseVersion})</span>
            </span>
          </div>
          <pre
            data-testid="skill-previous-version-diff"
            className="max-h-56 overflow-auto p-2.5 font-mono text-[10.5px] leading-relaxed text-foreground whitespace-pre"
          >
            {proposal.previousVersionDiff.unifiedDiff}
          </pre>
        </div>
      )}

      {overlayFiles.length > 0 && (
        <div className="space-y-2" data-testid="skill-overlay-files">
          <div className="rounded border border-border/70 bg-background/95 overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-2.5 py-1.5 text-[10.5px] font-medium text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <FileText className="size-3.5 text-primary" />
                <span>Skill overlay files (verbatim, untruncated)</span>
              </span>
              <span className="font-mono">
                {overlayFiles.length} file{overlayFiles.length === 1 ? '' : 's'} ·{' '}
                {overlayFiles.reduce((sum, f) => sum + f.bytes, 0)} bytes
              </span>
            </div>
            <ul className="divide-y divide-border/40 text-[11px]">
              {overlayFiles.map((file) => (
                <li key={file.path} className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5">
                  <code className="font-mono text-[10.5px] text-foreground break-all">{file.path}</code>
                  <div className="flex items-center gap-1.5">
                    <Badge variant="outline" className="font-mono text-[10px] px-1.5 py-0">
                      {file.bytes} bytes
                    </Badge>
                    <code className="font-mono text-[10px] text-muted-foreground">
                      sha256:{file.sha256.slice(0, 12)}
                    </code>
                  </div>
                </li>
              ))}
            </ul>
          </div>

          {overlayFiles.map((file) => (
            <div
              key={`verbatim-${file.path}`}
              className="rounded border border-border/70 bg-background/95 overflow-hidden"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-2.5 py-1 text-[10.5px] font-mono text-muted-foreground">
                <span className="text-foreground font-medium">{file.path}</span>
                <span>{file.bytes} bytes · verbatim</span>
              </div>
              <pre
                data-testid={`skill-verbatim-file-${file.path}`}
                className="max-h-72 overflow-auto p-2.5 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap break-words"
              >
                {file.content}
              </pre>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
