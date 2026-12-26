import { Button } from '@databricks/appkit-ui/react';
import { pilotEligible } from '../../../../shared/study-calibration';
import type { StudyArmsPlan, StudySpecRevision } from '../../../../shared/study-types';

/** The choice is part of the seal. Both options still require review before launch. */
export function FirstReadout({
  study,
  plan,
  disabled,
  onSelect,
}: {
  study: StudySpecRevision;
  plan: StudyArmsPlan;
  disabled: boolean;
  onSelect: () => void;
}) {
  const matrix = study.claims_matrix;
  if (!matrix || study.purpose_brief?.execution?.kind === 'data' || !pilotEligible(study.value_card, plan, matrix))
    return null;
  const setups = 1 + plan.arms.filter((arm) => arm.name !== 'current').length;
  const perSetup = matrix.rows.length * plan.attempts;
  return (
    <div className="w-full space-y-2 rounded-lg border border-border p-3 text-sm" data-testid="first-readout-choice">
      <h4 className="font-semibold">Start with a first readout</h4>
      <p>
        Check the graders, then run {perSetup * setups} trials on these {matrix.rows.length} cases. Skip the separate{' '}
        {perSetup * 3} consistency trials. You’ll see which cases passed and where the agent struggled. This cannot
        confirm a general improvement or promote a baseline.
      </p>
      <Button type="button" disabled={disabled} onClick={onSelect}>
        Lock first readout
      </Button>
      <p className="text-xs text-muted-foreground">
        For full confirmation with a separate consistency check, use the standard lock below.
      </p>
    </div>
  );
}
