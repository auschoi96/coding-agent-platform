import { confirmAppAction, prepareAppAction } from '@/lib/actions';
import type { ConfirmActionResponse, PrepareActionResponse } from '../../../shared/action-types';
import { buildStep9MeasurementRequest, type ResolvedStep9LaunchContext } from '../../../shared/study-launch-actions';
export * from '../../../shared/study-launch-actions';

export function prepareStep9Measurement(
  ctx: ResolvedStep9LaunchContext,
  guided = false
): Promise<PrepareActionResponse> {
  return prepareAppAction({
    action_name: 'launch_eval_run',
    ...(guided ? { studio_once: true } : {}),
    params: buildStep9MeasurementRequest(ctx),
  });
}

export function confirmStep9Measurement(
  confirmToken: string,
  acknowledgeUnknownCost = false,
  guided = false
): Promise<ConfirmActionResponse> {
  return confirmAppAction({
    confirm_token: confirmToken,
    ...(guided ? { studio_once: true } : {}),
    ...(acknowledgeUnknownCost ? { acknowledge_unknown_cost: true } : {}),
  });
}
