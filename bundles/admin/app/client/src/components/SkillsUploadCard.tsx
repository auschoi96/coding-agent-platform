import { useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Checkbox,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@databricks/appkit-ui/react';
import { ArrowLeft, CheckCircle2, FolderUp, GitCompare, PackagePlus, UploadCloud } from 'lucide-react';
import { Link } from 'react-router';
import { DraftRunWatch } from '@/components/DraftRunWatch';
import { SkillProposalDetails } from '@/components/SkillProposalDetails';
import { Failed, Panel } from '@/components/ui';
import { formatDiffValue, safeRelativeChangeUrl } from '@/lib/assistant';
import {
  buildQuickConfirmPayload,
  buildSkillDraftPreviewPayload,
  buildStageSkillFilesPayload,
  buildStageSkillZipPayload,
} from '@/lib/quick-edit-payloads';
import type { PendingDraftProposal, PreviousSkillVersionDiff } from '../../../shared/assistant-types';

interface StagedSkillSummaryView {
  stagingId: string;
  skillName: string;
  description: string;
  latestExistingVersion: number | null;
  suggestedVersion: number;
  hasPreviousVersionDiff: boolean;
  files: Array<{ relPath: string; bytes: number; sha256: string }>;
  totalBytes: number;
  stagedAt: string;
  expiresAt: string;
}

interface StageSkillResponse {
  staged: StagedSkillSummaryView;
  previousVersionDiff: PreviousSkillVersionDiff | null;
}

interface QuickConfirmResponse {
  runId: number;
  jobId: number;
  url: string | null;
  changeId: string;
  changeUrl: string;
}

interface DroppedEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (success: (entries: DroppedEntryLike[]) => void, error?: (err: unknown) => void) => void;
  };
}

function defaultSkillChangeId(skillName: string, version: number): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const cleanSlug = skillName.slice(0, 28);
  return `chg-skill-${cleanSlug}-v${version}-${stamp}`;
}

function extractApiError(raw: unknown, fallback: string): { error: string; nextAction: string | null } {
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : fallback;
    const nextAction = typeof rec.nextAction === 'string' && rec.nextAction.trim() ? rec.nextAction.trim() : null;
    return { error, nextAction };
  }
  return { error: fallback, nextAction: null };
}

async function readEntryRecursively(
  entry: DroppedEntryLike,
  prefix: string
): Promise<Array<{ path: string; bytes: Uint8Array }>> {
  const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.isFile && entry.file) {
    const fileObj = await new Promise<File>((resolve, reject) => {
      entry.file!(resolve, reject);
    });
    const buf = await fileObj.arrayBuffer();
    return [{ path: relPath, bytes: new Uint8Array(buf) }];
  }
  if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader();
    const allChildren: DroppedEntryLike[] = [];
    while (true) {
      const batch = await new Promise<DroppedEntryLike[]>((resolve, reject) => {
        reader.readEntries(resolve, reject);
      });
      if (batch.length === 0) break;
      allChildren.push(...batch);
    }
    const nested = await Promise.all(allChildren.map((child) => readEntryRecursively(child, relPath)));
    return nested.flat();
  }
  return [];
}

async function readBrowserFileList(fileList: FileList): Promise<Array<{ path: string; bytes: Uint8Array }>> {
  const out: Array<{ path: string; bytes: Uint8Array }> = [];
  for (let i = 0; i < fileList.length; i++) {
    const f = fileList.item(i);
    if (!f) continue;
    const webkitRel = (f as File & { webkitRelativePath?: string }).webkitRelativePath;
    const relPath = webkitRel && webkitRel.trim() ? webkitRel.trim() : f.name;
    const buf = await f.arrayBuffer();
    out.push({ path: relPath, bytes: new Uint8Array(buf) });
  }
  return out;
}

export function SkillsUploadCard({ onOpenManageSkills }: { onOpenManageSkills?: () => void }) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const [dragActive, setDragActive] = useState(false);
  const [staging, setStaging] = useState(false);
  const [staged, setStaged] = useState<StagedSkillSummaryView | null>(null);
  const [stagedDiff, setStagedDiff] = useState<PreviousSkillVersionDiff | null>(null);

  const [versionText, setVersionText] = useState('1');
  const [changeId, setChangeId] = useState('');
  const [note, setNote] = useState('');
  const [registerInConfig, setRegisterInConfig] = useState(false);
  const [skillsSchema, setSkillsSchema] = useState<'cap_skills_stable' | 'cap_skills_beta'>('cap_skills_stable');

  const [previewLoading, setPreviewLoading] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);
  const [proposal, setProposal] = useState<PendingDraftProposal | null>(null);
  const [confirmed, setConfirmed] = useState<QuickConfirmResponse | null>(null);
  const [error, setError] = useState<{ message: string; nextAction: string | null } | null>(null);

  const stageCollectedFiles = async (collected: Array<{ path: string; bytes: Uint8Array }>) => {
    if (collected.length === 0) return;
    setError(null);
    setProposal(null);
    setConfirmed(null);
    setStaging(true);
    try {
      const isSingleZip = collected.length === 1 && collected[0].path.toLowerCase().endsWith('.zip');
      const bodyPayload = isSingleZip
        ? buildStageSkillZipPayload(collected[0].bytes)
        : buildStageSkillFilesPayload(collected);

      const res = await fetch('/api/cc/skills/stage', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CC-Action': 'stage-skill',
        },
        body: JSON.stringify(bodyPayload),
      });
      const raw: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const parsed = extractApiError(raw, `HTTP ${res.status}`);
        setError({ message: parsed.error, nextAction: parsed.nextAction });
        return;
      }
      const data = raw as StageSkillResponse;
      setStaged(data.staged);
      setStagedDiff(data.previousVersionDiff ?? null);
      setVersionText(String(data.staged.suggestedVersion));
      setChangeId(defaultSkillChangeId(data.staged.skillName, data.staged.suggestedVersion));
      setNote('');
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setStaging(false);
    }
  };

  const handleFileInput = async (ev: ChangeEvent<HTMLInputElement>) => {
    const list = ev.target.files;
    if (!list || list.length === 0) return;
    const collected = await readBrowserFileList(list);
    ev.target.value = '';
    await stageCollectedFiles(collected);
  };

  const handleDrop = async (ev: DragEvent<HTMLDivElement>) => {
    ev.preventDefault();
    setDragActive(false);
    const items = ev.dataTransfer?.items;
    if (items && items.length > 0) {
      const entries: DroppedEntryLike[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i] as DataTransferItem & { webkitGetAsEntry?: () => DroppedEntryLike | null };
        const entry = item.webkitGetAsEntry?.();
        if (entry) entries.push(entry);
      }
      if (entries.length > 0) {
        const nested = await Promise.all(entries.map((entry) => readEntryRecursively(entry, '')));
        const flat = nested.flat();
        if (flat.length > 0) {
          await stageCollectedFiles(flat);
          return;
        }
      }
    }
    if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
      const collected = await readBrowserFileList(ev.dataTransfer.files);
      await stageCollectedFiles(collected);
    }
  };

  const handlePreview = async () => {
    if (!staged) return;
    setError(null);
    const parsedVersion = Number(versionText.trim());
    if (!Number.isInteger(parsedVersion) || parsedVersion < 1 || parsedVersion > 999) {
      setError({ message: 'Version must be an integer between 1 and 999.', nextAction: null });
      return;
    }
    setPreviewLoading(true);
    try {
      const payload = buildSkillDraftPreviewPayload({
        changeId,
        stagingId: staged.stagingId,
        version: parsedVersion,
        registerInConfig,
        skillsSchema,
        note,
      });
      const res = await fetch('/api/cc/draft/quick-preview', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CC-Action': 'draft-quick-preview',
        },
        body: JSON.stringify(payload),
      });
      const raw: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const parsed = extractApiError(raw, `HTTP ${res.status}`);
        setError({ message: parsed.error, nextAction: parsed.nextAction });
        return;
      }
      setProposal(raw as PendingDraftProposal);
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleConfirm = async () => {
    if (!proposal) return;
    setError(null);
    setConfirmLoading(true);
    try {
      const res = await fetch('/api/cc/draft/quick-confirm', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CC-Action': 'draft-quick-confirm',
        },
        body: JSON.stringify(buildQuickConfirmPayload(proposal.proposalToken)),
      });
      const raw: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const parsed = extractApiError(raw, `HTTP ${res.status}`);
        setError({ message: parsed.error, nextAction: parsed.nextAction });
        return;
      }
      setConfirmed(raw as QuickConfirmResponse);
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setConfirmLoading(false);
    }
  };

  const resetUpload = () => {
    setStaged(null);
    setStagedDiff(null);
    setProposal(null);
    setConfirmed(null);
    setError(null);
  };

  const safeChangeLink = confirmed ? safeRelativeChangeUrl(confirmed.changeUrl, confirmed.changeId) : null;

  return (
    <Panel
      title="Skills overlay staging & versioned drafts"
      description="Drop a skill folder, SKILL.md + companion files, or .zip (<= 256 KiB/file, <= 2 MiB total UTF-8 text) to stage under your sign-in and draft skills/<name>/v<N>/<name>/..."
      source="Unity Catalog Files API (OBO WRITE_VOLUME to cap_evals.benchmark_sessions/_skills_staging) + cap-draft-change"
      icon={<PackagePlus />}
      iconTone="primary"
      action={
        onOpenManageSkills ? (
          <Button type="button" variant="outline" size="sm" onClick={onOpenManageSkills}>
            Edit enabled skills
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-4">
        <p
          data-testid="skills-measure-before-adopt-note"
          className="text-xs text-muted-foreground rounded-md border border-border/60 bg-muted/20 px-3 py-2"
        >
          To measure a new skill version before developers see it, leave coding-agent config unchecked, apply the change
          set so the folder enters the eval wheel, click{' '}
          <span className="font-medium text-foreground">Measure it first</span> above, then enable it with{' '}
          <span className="font-medium text-foreground">Edit enabled skills</span> on a Better or Safe verdict.
        </p>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".md,.txt,.json,.yaml,.yml,.toml,.py,.sh,.zip"
          data-testid="skills-file-input"
          className="hidden"
          onChange={(e) => void handleFileInput(e)}
        />
        <input
          ref={(el) => {
            folderInputRef.current = el;
            if (el) {
              el.setAttribute('webkitdirectory', '');
              el.setAttribute('directory', '');
            }
          }}
          type="file"
          multiple
          data-testid="skills-folder-input"
          className="hidden"
          onChange={(e) => void handleFileInput(e)}
        />

        {confirmed ? (
          <div className="space-y-3">
            <DraftRunWatch run={confirmed.runId} initialUrl={confirmed.url} initialChangeId={confirmed.changeId} />
            <div className="flex flex-wrap items-center justify-between gap-2">
              {safeChangeLink && (
                <Button asChild size="sm" variant="outline">
                  <Link to={safeChangeLink}>Open approval card ({safeChangeLink})</Link>
                </Button>
              )}
              <Button type="button" size="sm" variant="outline" onClick={resetUpload}>
                Stage another skill
              </Button>
            </div>
          </div>
        ) : proposal ? (
          <div className="space-y-3 text-xs" data-testid="skills-confirm-view">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/25 px-3 py-2">
              <span className="text-foreground font-medium">{proposal.summary}</span>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{proposal.changeId}</code>
            </div>

            {proposal.diffLines && proposal.diffLines.length > 0 && (
              <div className="rounded border border-border/70 bg-background overflow-hidden">
                <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground">
                  <span>Server-computed diff from installed inputs</span>
                  <span className="font-mono">
                    {proposal.diffLines.length} change{proposal.diffLines.length === 1 ? '' : 's'}
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-[11px]">
                    <thead>
                      <tr className="border-b border-border/50 bg-muted/20 text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                        <th className="px-2 py-1 font-medium">File</th>
                        <th className="px-2 py-1 font-medium">Path</th>
                        <th className="px-2 py-1 font-medium">Old → New</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/40">
                      {proposal.diffLines.map((line) => (
                        <tr
                          key={`${line.file}:${line.path}:${line.op}:${formatDiffValue(line.oldValue, 'old')}:${formatDiffValue(line.newValue, 'new')}`}
                        >
                          <td className="px-2 py-1.5 align-top font-mono text-[10.5px] text-muted-foreground whitespace-nowrap">
                            {line.file}
                          </td>
                          <td className="px-2 py-1.5 align-top font-mono text-[10.5px] text-foreground break-all">
                            {line.path}
                          </td>
                          <td className="px-2 py-1.5 align-top font-mono text-[10.5px] break-all">
                            <span className="inline-block rounded bg-destructive/10 px-1 py-0.5 text-destructive line-through decoration-destructive/60">
                              {formatDiffValue(line.oldValue, 'old')}
                            </span>
                            <span className="mx-1 text-muted-foreground">→</span>
                            <span className="inline-block rounded bg-success/15 px-1 py-0.5 text-foreground font-medium">
                              {formatDiffValue(line.newValue, 'new')}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <SkillProposalDetails proposal={proposal} />

            {error && <Failed error={error.message} nextAction={error.nextAction} />}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={confirmLoading}
                onClick={() => {
                  setProposal(null);
                  setError(null);
                }}
              >
                <ArrowLeft className="size-3.5 mr-1" />
                Back to staged settings
              </Button>
              <Button type="button" size="sm" disabled={confirmLoading} onClick={() => void handleConfirm()}>
                <CheckCircle2 className="size-3.5 mr-1.5" />
                {confirmLoading ? 'Starting cap-draft-change…' : 'Confirm & Draft'}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div
              data-testid="skills-dropzone"
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => void handleDrop(e)}
              className={
                dragActive
                  ? 'rounded-lg border-2 border-dashed border-primary bg-primary/5 p-5 text-center transition-colors'
                  : 'rounded-lg border border-dashed border-border/80 bg-muted/20 p-5 text-center transition-colors'
              }
            >
              <div className="mx-auto flex max-w-xl flex-col items-center gap-2">
                <UploadCloud className="size-6 text-primary" />
                <div className="text-sm font-medium text-foreground">
                  {staging
                    ? 'Staging skill files to Unity Catalog volume as you…'
                    : 'Drop a skill folder, SKILL.md + files, or .zip archive here'}
                </div>
                <p className="text-xs text-muted-foreground">
                  Requires plain-YAML <code>SKILL.md</code> frontmatter (<code>name</code>, <code>description</code>),
                  strict UTF-8 text only (no binary or NUL bytes), &le; 256 KiB per file, and &le; 2 MiB total.
                </p>
                <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={staging}
                    onClick={() => folderInputRef.current?.click()}
                  >
                    <FolderUp className="size-3.5 mr-1.5" />
                    Choose skill folder
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={staging}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <UploadCloud className="size-3.5 mr-1.5" />
                    Choose .zip or files
                  </Button>
                </div>
              </div>
            </div>

            {staged && (
              <div
                className="rounded-lg border border-border/70 bg-muted/15 p-3.5 space-y-3.5 text-xs"
                data-testid="staged-skill-summary"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-foreground">{staged.skillName}</span>
                      <Badge variant="secondary" className="font-mono text-[10px]">
                        suggested v{staged.suggestedVersion}
                      </Badge>
                      {staged.latestExistingVersion !== null && (
                        <Badge variant="outline" className="font-mono text-[10px]">
                          latest existing: v{staged.latestExistingVersion}
                        </Badge>
                      )}
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {staged.totalBytes} bytes
                      </Badge>
                    </div>
                    <p className="text-muted-foreground">{staged.description}</p>
                  </div>
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                    {staged.stagingId}
                  </code>
                </div>

                <div className="rounded border border-border/60 bg-background/90 px-2.5 py-2 space-y-1">
                  <div className="text-[10.5px] font-medium text-muted-foreground">Staged files</div>
                  {staged.files.map((f) => (
                    <div key={f.relPath} className="flex items-center justify-between gap-2 font-mono text-[11px]">
                      <span className="text-foreground">{f.relPath}</span>
                      <span className="text-muted-foreground">{f.bytes} bytes</span>
                    </div>
                  ))}
                </div>

                {stagedDiff && (
                  <div className="rounded border border-border/70 bg-background/95 overflow-hidden">
                    <div className="flex items-center gap-1.5 border-b border-border/60 bg-muted/40 px-2.5 py-1.5 text-[10.5px] font-medium text-muted-foreground">
                      <GitCompare className="size-3.5 text-primary" />
                      <span>Diff against latest existing version (v{stagedDiff.baseVersion})</span>
                    </div>
                    <pre className="max-h-44 overflow-auto p-2 font-mono text-[10.5px] text-foreground whitespace-pre">
                      {stagedDiff.unifiedDiff}
                    </pre>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="skill-version-input">Target version (vN)</Label>
                    <Input
                      id="skill-version-input"
                      type="number"
                      min={1}
                      max={999}
                      value={versionText}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setVersionText(nextVal);
                        const num = Number(nextVal.trim());
                        if (Number.isInteger(num) && num >= 1 && num <= 999) {
                          setChangeId(defaultSkillChangeId(staged.skillName, num));
                        }
                      }}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="skill-change-id-input">Change ID</Label>
                    <Input
                      id="skill-change-id-input"
                      value={changeId}
                      onChange={(e) => setChangeId(e.target.value)}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="skill-note-input">Note (optional)</Label>
                    <Input
                      id="skill-note-input"
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      placeholder="Reason for skill version"
                      className="text-xs"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-border/60 bg-background/80 px-3 py-2">
                  <label className="flex items-center gap-2 cursor-pointer text-xs text-foreground">
                    <Checkbox
                      checked={registerInConfig}
                      onCheckedChange={(checked) => setRegisterInConfig(checked === true)}
                    />
                    <span>
                      Also add to <code>coding-agent-config.json</code> <code>skills.names</code>
                    </span>
                  </label>

                  <div className="flex items-center gap-2">
                    <Label htmlFor="skill-schema-select" className="text-xs text-muted-foreground">
                      UC schema
                    </Label>
                    <Select
                      value={skillsSchema}
                      onValueChange={(val) => setSkillsSchema(val as 'cap_skills_stable' | 'cap_skills_beta')}
                    >
                      <SelectTrigger id="skill-schema-select" className="h-7 w-44 font-mono text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="cap_skills_stable">cap_skills_stable</SelectItem>
                        <SelectItem value="cap_skills_beta">cap_skills_beta</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {registerInConfig && (
                  <Alert
                    className="border-warning/50 bg-warning/10 py-2"
                    data-testid="upload-register-in-config-warning"
                  >
                    <AlertDescription className="text-[11px] text-muted-foreground">
                      <code>coding-agent-config.json</code> will reference the new skill version (published to Unity
                      Catalog at <code>apply</code> by <code>cap-deploy</code>). If publishing has not happened yet,
                      developers&apos; next <code>ug configure</code> will name an unpublished skill.
                    </AlertDescription>
                  </Alert>
                )}

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-muted-foreground">
                    Or ask the Kit Assistant to inspect <code>{staged.stagingId}</code> via{' '}
                    <code>read_staged_skill</code>.
                  </span>
                  <div className="flex items-center gap-2">
                    <Button type="button" variant="outline" size="sm" onClick={resetUpload}>
                      Clear
                    </Button>
                    <Button type="button" size="sm" disabled={previewLoading} onClick={() => void handlePreview()}>
                      {previewLoading ? 'Building preview…' : 'Preview skill draft'}
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {error && <Failed error={error.message} nextAction={error.nextAction} />}
          </>
        )}
      </div>
    </Panel>
  );
}
