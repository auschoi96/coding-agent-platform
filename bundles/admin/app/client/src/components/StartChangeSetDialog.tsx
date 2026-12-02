import { Link } from 'react-router';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@databricks/appkit-ui/react';
import { ArrowRight, Info, Sparkles } from 'lucide-react';
import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { PlainInlineCode } from '@/components/ui';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';

export interface StartChangeSetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  assistantAvailable: boolean;
  hasAccessProblem?: boolean;
}

/**
 * Navigation-only chooser opened from the Change sets header and empty state.
 * Never writes files or launches draft jobs itself; routes to existing guarded
 * flows so admins inspect live workspace state first.
 */
export function StartChangeSetDialog({
  open,
  onOpenChange,
  assistantAvailable,
  hasAccessProblem = false,
}: StartChangeSetDialogProps) {
  const copy = PAGE_PLAIN_COPY.changeSets.startChangeSet;

  const openAssistant = () => {
    onOpenChange(false);
    window.dispatchEvent(
      new CustomEvent(CAP_OPEN_ASSISTANT_EVENT, {
        detail: { prompt: copy.assistantRow.prefillPrompt },
      })
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="start-change-set-dialog" className="max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{copy.dialogTitle}</DialogTitle>
          <DialogDescription>{copy.dialogSubtitle}</DialogDescription>
        </DialogHeader>

        {hasAccessProblem && (
          <div
            data-testid="start-change-set-permission-callout"
            className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
          >
            <Info className="size-3.5 shrink-0 mt-0.5 text-warning-foreground" aria-hidden="true" />
            <span>{copy.permissionNotice}</span>
          </div>
        )}

        <div className="space-y-4">
          <section className="space-y-2" aria-label={copy.guidedHeading}>
            <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {copy.guidedHeading}
            </div>
            <div className="grid grid-cols-1 gap-2">
              {copy.rows.map((row) => (
                <Link
                  key={row.id}
                  to={row.to}
                  data-testid={`start-change-set-row-${row.id}`}
                  onClick={() => onOpenChange(false)}
                  className="group flex items-start justify-between gap-3 rounded-lg border border-border/80 bg-card px-3.5 py-2.5 text-left transition-colors hover:border-primary/50 hover:bg-muted/35"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-sm font-semibold text-foreground group-hover:text-primary">{row.title}</div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      <PlainInlineCode text={row.summary} />
                    </p>
                  </div>
                  <ArrowRight
                    className="size-4 shrink-0 mt-1 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-primary"
                    aria-hidden="true"
                  />
                </Link>
              ))}
            </div>
          </section>

          <section className="space-y-2" aria-label={copy.otherHeading}>
            <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {copy.otherHeading}
            </div>
            <div
              data-testid="start-change-set-row-assistant"
              className="rounded-lg border border-border/80 bg-muted/20 px-3.5 py-2.5 space-y-2"
            >
              <div className="space-y-0.5">
                <div className="text-sm font-semibold text-foreground">{copy.assistantRow.title}</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  <PlainInlineCode
                    text={
                      assistantAvailable ? copy.assistantRow.availableSummary : copy.assistantRow.unavailableSummary
                    }
                  />
                </p>
              </div>
              {assistantAvailable && (
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="start-change-set-assistant-btn"
                    onClick={openAssistant}
                  >
                    <Sparkles className="size-3.5 mr-1.5 text-primary" aria-hidden="true" />
                    {copy.assistantRow.buttonLabel}
                  </Button>
                </div>
              )}
              <p
                data-testid="start-change-set-assistant-manual"
                className="text-xs leading-relaxed text-muted-foreground"
              >
                <PlainInlineCode text={copy.assistantRow.manualLine} />
              </p>
            </div>
          </section>

          <section className="space-y-2 border-t border-border/70 pt-3" aria-label={copy.outsideHeading}>
            <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {copy.outsideHeading}
            </div>
            <div className="space-y-2">
              {copy.outsideRows.map((row) => (
                <div
                  key={row.id}
                  data-testid={`start-change-set-outside-${row.id}`}
                  className="rounded-lg border border-border/60 bg-muted/15 px-3.5 py-2.5 space-y-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">{row.title}</span>
                    {row.linkLabel && row.linkTo && (
                      <Link
                        to={row.linkTo}
                        data-testid={`start-change-set-outside-link-${row.id}`}
                        onClick={() => onOpenChange(false)}
                        className="text-xs font-medium text-primary underline underline-offset-4 hover:text-primary/80"
                      >
                        {row.linkLabel}
                      </Link>
                    )}
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    <PlainInlineCode text={row.summary} />
                  </p>
                </div>
              ))}
            </div>
          </section>

          {!hasAccessProblem && (
            <p
              data-testid="start-change-set-permission-note"
              className="text-[11px] leading-relaxed text-muted-foreground border-t border-border/60 pt-2.5"
            >
              {copy.permissionNotice}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
