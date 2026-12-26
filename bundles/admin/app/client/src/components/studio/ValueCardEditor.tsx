import { MAX_EVAL_ATTEMPTS } from '../../../../shared/action-types';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Label,
} from '@databricks/appkit-ui/react';
import { Lock, Plus, Trash2 } from 'lucide-react';
import { validateStep3ValueCardClient } from '@/lib/studies';
import { BusinessOutcome, BusinessOutcomeEditor } from './BusinessOutcome';
import {
  STUDY_CLAIM_DIRECTIONS,
  STUDY_ESTIMANDS,
  STUDY_GROUND_TRUTH_SOURCES,
  type StudyClaimDirection,
  type StudyClaimSpec,
  type StudyEstimand,
  type StudyGroundTruthSource,
  type StudyStatus,
  type StudyValueCard,
} from '../../../../shared/study-types';

export interface ValueCardEditorProps {
  valueCard: StudyValueCard;
  status: StudyStatus;
  valueCardDigest: string | null;
  cardLockedBy: string | null;
  cardLockedAt: string | null;
  customRuntime?: boolean;
  canEdit: boolean;
  busy: boolean;
  onChange: (next: StudyValueCard) => void;
  onSaveDraft: () => void;
  onLockCard: () => void;
}

export function ValueCardEditor({
  valueCard,
  status,
  valueCardDigest,
  cardLockedBy,
  cardLockedAt,
  customRuntime,
  canEdit,
  busy,
  onChange,
  onSaveDraft,
  onLockCard,
}: ValueCardEditorProps) {
  const isLocked = status !== 'draft';
  const validation = validateStep3ValueCardClient(valueCard);
  const baseline = valueCard.claims.some((c) => c.pre_registered_claim === 'baseline');
  const incompatible = baseline && customRuntime;
  const editable = canEdit && !isLocked && !busy;

  const updateClaim = (claimId: string, patch: Partial<StudyClaimSpec>) => {
    onChange({
      ...valueCard,
      claims: valueCard.claims.map((c) => (c.claim_id === claimId ? { ...c, ...patch } : c)),
    });
  };

  const addClaim = () => {
    const nextIdx = valueCard.claims.length + 1;
    const nextId = `C${nextIdx}`;
    onChange({
      ...valueCard,
      claims: [
        ...valueCard.claims,
        {
          claim_id: nextId,
          claim_text: '',
          estimand: 'fixed_suite',
          pre_registered_claim: baseline ? 'baseline' : 'better',
          ground_truth_source: 'independent_test_suite',
          ground_truth_ref: '',
          falsifier_rule: '',
          sequence_order: nextIdx,
        },
      ],
    });
  };

  const removeClaim = (claimId: string) => {
    onChange({
      ...valueCard,
      claims: valueCard.claims
        .filter((c) => c.claim_id !== claimId)
        .map((c, idx) => ({ ...c, sequence_order: idx + 1 })),
    });
  };

  return (
    <Card data-testid="value-card-editor">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">Step 3 — Value Card</CardTitle>
            <CardDescription>
              Use an independent source to check each claim. You can save a draft before locking the card.
            </CardDescription>
          </div>
          {isLocked && valueCardDigest && (
            <Badge variant="outline" className="font-mono text-xs">
              <Lock className="mr-1 size-3" aria-hidden="true" />
              {valueCardDigest.slice(0, 12)}
            </Badge>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {incompatible && (
          <p role="alert" className="text-sm text-destructive">
            A custom runtime needs a comparison against the published harness. Select a comparison goal below.
          </p>
        )}
        {isLocked && (
          <Alert data-testid="value-card-locked-banner">
            <AlertTitle>Value Card locked (immutable Stage 1 pre-registration)</AlertTitle>
            <AlertDescription className="space-y-1 text-xs">
              <div>
                Digest: <span className="font-mono">{valueCardDigest ?? '—'}</span>
              </div>
              <div>
                Locked by {cardLockedBy ?? 'approver'} at {cardLockedAt ?? '—'}. To change claims, start a new study.
              </div>
            </AlertDescription>
          </Alert>
        )}

        {!isLocked &&
          !validation.ok &&
          valueCard.claims.some((c) => c.claim_text || c.ground_truth_ref || c.falsifier_rule) && (
            <Alert variant="destructive" data-testid="value-card-refusals">
              <AlertTitle>Before you lock the card</AlertTitle>
              <AlertDescription>
                <ul className="list-disc space-y-1 pl-4 text-xs">
                  {validation.errors.map((err) => (
                    <li key={err}>{err}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

        {editable && valueCard.business_outcome ? (
          <BusinessOutcomeEditor
            outcome={valueCard.business_outcome}
            onChange={(business_outcome) => onChange({ ...valueCard, business_outcome })}
          />
        ) : (
          <BusinessOutcome outcome={valueCard.business_outcome} />
        )}

        <div className="space-y-3">
          {valueCard.claims.map((claim) => (
            <div
              key={`${claim.claim_id}-${claim.sequence_order}`}
              className="space-y-3 rounded-lg border border-border p-3"
              data-testid={`claim-row-${claim.claim_id}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs font-semibold text-foreground">
                  {claim.claim_id} (#{claim.sequence_order})
                </span>
                {editable && valueCard.claims.length > 1 && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => removeClaim(claim.claim_id)}>
                    <Trash2 className="mr-1 size-3.5" aria-hidden="true" />
                    Remove
                  </Button>
                )}
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                <div className="space-y-1 md:col-span-2">
                  <Label htmlFor={`claim-text-${claim.claim_id}`}>What should the agent achieve?</Label>
                  <textarea
                    id={`claim-text-${claim.claim_id}`}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    rows={2}
                    disabled={!editable}
                    value={claim.claim_text}
                    onChange={(e) => updateClaim(claim.claim_id, { claim_text: e.target.value })}
                    placeholder="For example, migrated queries return the same rows and column types."
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`claim-estimand-${claim.claim_id}`}>Which tasks does the claim cover?</Label>
                  <select
                    id={`claim-estimand-${claim.claim_id}`}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    disabled={!editable}
                    value={claim.estimand}
                    onChange={(e) => updateClaim(claim.claim_id, { estimand: e.target.value as StudyEstimand })}
                  >
                    {STUDY_ESTIMANDS.map((est) => (
                      <option key={est} value={est}>
                        {est === 'fixed_suite' ? 'Only the tasks in this suite' : 'The wider population of tasks'}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`claim-dir-${claim.claim_id}`}>Measurement goal</Label>
                  <select
                    id={`claim-dir-${claim.claim_id}`}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    disabled={!editable}
                    value={claim.pre_registered_claim}
                    onChange={(e) =>
                      updateClaim(claim.claim_id, {
                        pre_registered_claim: e.target.value as StudyClaimDirection,
                        margin: null,
                      })
                    }
                  >
                    {STUDY_CLAIM_DIRECTIONS.map((dir) => (
                      <option key={dir} value={dir}>
                        {dir === 'baseline'
                          ? 'Measure current performance'
                          : dir === 'better'
                            ? 'Test for a gain'
                            : 'Check for an unacceptable drop'}
                      </option>
                    ))}
                  </select>
                </div>

                {claim.pre_registered_claim === 'safe' && (
                  <div className="space-y-1">
                    <Label htmlFor={`claim-margin-${claim.claim_id}`}>Non-inferiority margin (0 &lt; m &lt; 1)</Label>
                    <input
                      id={`claim-margin-${claim.claim_id}`}
                      type="number"
                      step="0.01"
                      min="0.01"
                      max="0.99"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={claim.margin ?? ''}
                      onChange={(e) =>
                        updateClaim(claim.claim_id, {
                          margin: e.target.value === '' ? null : Number(e.target.value),
                        })
                      }
                    />
                  </div>
                )}

                <div className="space-y-1">
                  <Label htmlFor={`claim-gt-src-${claim.claim_id}`}>What determines the correct answer?</Label>
                  <select
                    id={`claim-gt-src-${claim.claim_id}`}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    disabled={!editable}
                    value={claim.ground_truth_source}
                    onChange={(e) =>
                      updateClaim(claim.claim_id, {
                        ground_truth_source: e.target.value as StudyGroundTruthSource,
                      })
                    }
                  >
                    {STUDY_GROUND_TRUTH_SOURCES.map((src) => (
                      <option key={src} value={src}>
                        {src.replaceAll('_', ' ')}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`claim-gt-ref-${claim.claim_id}`}>Reference or test command</Label>
                  <input
                    id={`claim-gt-ref-${claim.claim_id}`}
                    type="text"
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={claim.ground_truth_ref}
                    onChange={(e) => updateClaim(claim.claim_id, { ground_truth_ref: e.target.value })}
                    placeholder="e.g., pytest /tests/test_migrations.py"
                  />
                </div>

                <div className="space-y-1 md:col-span-2">
                  <Label htmlFor={`claim-falsifier-${claim.claim_id}`}>What result would disprove this claim?</Label>
                  <input
                    id={`claim-falsifier-${claim.claim_id}`}
                    type="text"
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={claim.falsifier_rule}
                    onChange={(e) => updateClaim(claim.claim_id, { falsifier_rule: e.target.value })}
                    placeholder="For example, one missing row fails the migration."
                  />
                </div>
              </div>
            </div>
          ))}
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="value-card-caveat">What are the limits of this claim?</Label>
            <input
              id="value-card-caveat"
              type="text"
              disabled={!editable}
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
              value={valueCard.non_productivity_caveat ?? ''}
              onChange={(e) => onChange({ ...valueCard, non_productivity_caveat: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="value-card-attempts">Planned attempts per task (1–{MAX_EVAL_ATTEMPTS})</Label>
            <input
              id="value-card-attempts"
              type="number"
              min={1}
              max={MAX_EVAL_ATTEMPTS}
              disabled={!editable}
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
              value={valueCard.planned_attempts ?? ''}
              onChange={(e) =>
                onChange({
                  ...valueCard,
                  planned_attempts: e.target.value === '' ? null : Number(e.target.value),
                })
              }
            />
          </div>
        </div>

        {!isLocked && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
            <Button type="button" variant="outline" size="sm" disabled={!editable} onClick={addClaim}>
              <Plus className="mr-1.5 size-3.5" aria-hidden="true" />
              Add Claim
            </Button>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="save-value-card-btn"
                disabled={!canEdit || busy || !validation.ok || incompatible}
                onClick={onSaveDraft}
              >
                Save Draft Revision
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid="lock-value-card-btn"
                disabled={!canEdit || busy || !validation.ok || incompatible}
                onClick={onLockCard}
              >
                <Lock className="mr-1.5 size-3.5" aria-hidden="true" />
                Lock Value Card (Step 3)
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
