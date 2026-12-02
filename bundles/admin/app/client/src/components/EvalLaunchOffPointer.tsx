import { Button } from '@databricks/appkit-ui/react';
import { Sparkles } from 'lucide-react';
import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { PlainInlineCode } from '@/components/ui';
import { useAssistantAvailability } from '@/lib/assistant-availability';
import { EVAL_LAUNCH_OFF_COPY } from '../../../shared/tour-content';

/** Where in-app eval launch is off: how to turn it on, by the assistant (when available) and always by hand. Opens, never sends. */
export function EvalLaunchOffPointer({ onBeforeOpenAssistant }: { onBeforeOpenAssistant?: () => void }) {
  const { available } = useAssistantAvailability();
  const copy = EVAL_LAUNCH_OFF_COPY;
  const openAssistant = () => {
    onBeforeOpenAssistant?.();
    window.dispatchEvent(new CustomEvent(CAP_OPEN_ASSISTANT_EVENT, { detail: { prompt: copy.assistantPrompt } }));
  };
  return (
    <div
      data-testid="eval-launch-off-pointer"
      className="mt-2 space-y-1.5 text-xs leading-relaxed text-muted-foreground"
    >
      <p>
        <PlainInlineCode text={copy.lead} />
      </p>
      <ul className="list-disc space-y-1 pl-4">
        {available && (
          <li>
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto p-0 text-xs"
              data-testid="eval-launch-off-ask-assistant"
              onClick={openAssistant}
            >
              <Sparkles className="size-3.5 mr-1 text-primary" aria-hidden="true" />
              {copy.assistantLabel}
            </Button>
          </li>
        )}
        <li data-testid="eval-launch-off-manual">
          <PlainInlineCode text={copy.manual} />
        </li>
      </ul>
      <p>{copy.after}</p>
    </div>
  );
}
