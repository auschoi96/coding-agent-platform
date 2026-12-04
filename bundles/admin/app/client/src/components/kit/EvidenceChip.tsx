import type { ReactNode } from 'react';
import { Badge } from '@databricks/appkit-ui/react';
import { AlertCircle, AlertTriangle, Check, Info } from 'lucide-react';
import { SourceInfoPopover } from '@/components/ui';
import { cn } from '@/lib/utils';
import { formatUpdatedLabel, type EvidenceLevel } from './helpers';

export type ChipVariant = 'neutral' | 'outline' | 'success' | 'caution' | 'risk' | 'info' | 'sample';

const CHIP_CLASS: Record<ChipVariant, string> = {
  neutral: 'bg-muted text-text-on-muted border-transparent',
  outline: 'bg-card text-foreground border-border',
  success: 'bg-success-subtle text-foreground border-success-line',
  caution: 'bg-warning-subtle text-foreground border-warning-line',
  risk: 'bg-destructive-subtle text-destructive border-destructive-line',
  info: 'bg-info-subtle text-link border-info-line',
  sample: 'bg-card text-muted-foreground border-dashed border-border',
};

function defaultChipIcon(variant: ChipVariant): ReactNode {
  if (variant === 'success')
    return <Check className="size-3.5 shrink-0 text-success" strokeWidth={2.5} aria-hidden="true" />;
  if (variant === 'caution')
    return <AlertTriangle className="size-3.5 shrink-0 text-warning-foreground" aria-hidden="true" />;
  if (variant === 'risk') return <AlertCircle className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />;
  if (variant === 'info') return <Info className="size-3.5 shrink-0 text-link" aria-hidden="true" />;
  return null;
}

export function Chip({
  variant = 'neutral',
  icon,
  className,
  children,
}: {
  variant?: ChipVariant;
  icon?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const renderedIcon = icon === undefined ? defaultChipIcon(variant) : icon;
  return (
    <Badge
      variant="outline"
      data-chip-variant={variant}
      className={cn(
        'inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap',
        CHIP_CLASS[variant],
        className
      )}
    >
      {renderedIcon}
      <span>{children}</span>
    </Badge>
  );
}

export function EvidenceChip({
  level,
  note,
  className,
}: {
  level: EvidenceLevel;
  /** Short note for Partial ("what is missing") or Unknown ("why"). */
  note?: string;
  className?: string;
}) {
  if (level === 'Measured') {
    return (
      <Chip variant="success" className={className}>
        Measured
      </Chip>
    );
  }
  if (level === 'Observed' || level === 'Estimated') {
    return (
      <Chip variant="outline" className={className}>
        {level}
      </Chip>
    );
  }
  if (level === 'Partial') {
    return (
      <span
        data-evidence-level="Partial"
        className={cn(
          'inline-flex h-6 items-center gap-1.5 rounded-full border border-warning-line bg-warning-subtle px-2.5 text-xs font-medium text-foreground whitespace-nowrap',
          className
        )}
      >
        <span className="size-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />
        <span>{note ? `Partial: ${note}` : 'Partial'}</span>
      </span>
    );
  }
  // Unknown: the word "Unknown" in Gray Text (kit §8.1), with optional reason.
  return (
    <span
      data-evidence-level="Unknown"
      className={cn(
        'inline-flex h-6 items-center gap-1.5 rounded-full bg-muted px-2.5 text-xs font-medium text-muted-foreground whitespace-nowrap',
        className
      )}
    >
      <span>{note ? `Unknown: ${note}` : 'Unknown'}</span>
    </span>
  );
}

// Kit §6 & §8.1: one evidence chip per section next to the title, followed by the ⓘ popover and freshness timestamp.
export function SectionEvidenceHeader({
  title,
  evidence,
  evidenceNote,
  source,
  formula,
  updatedAt,
  freshness,
  stale = false,
  action,
  now,
  className,
}: {
  title: ReactNode;
  evidence: EvidenceLevel;
  /** Short note for Partial or Unknown evidence levels. */
  evidenceNote?: string;
  source: ReactNode;
  /** Formula / assumptions shown behind the ⓘ popover when evidence is Estimated (kit §8.1). */
  formula?: ReactNode;
  updatedAt?: string | null;
  freshness?: string | null;
  stale?: boolean;
  action?: ReactNode;
  now?: number;
  className?: string;
}) {
  const freshnessText = freshness ?? formatUpdatedLabel(updatedAt, now);
  const popoverContent = formula ? (
    <>
      <span>{source}</span>
      <span className="mt-1.5 block text-muted-foreground">Formula: {formula}</span>
    </>
  ) : (
    source
  );

  return (
    <div
      className={cn('flex flex-wrap items-center justify-between gap-2', className)}
      data-testid="section-evidence-header"
    >
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <h3 className="text-[15px] font-semibold leading-snug text-foreground">{title}</h3>
        <EvidenceChip level={evidence} note={evidenceNote} />
        <SourceInfoPopover source={popoverContent} compact />
      </div>
      <div className="flex items-center gap-3 shrink-0">
        {freshnessText && (
          <span
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap"
            data-testid="section-freshness"
            data-stale={stale ? 'true' : 'false'}
          >
            {stale && <span className="size-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />}
            <span>{freshnessText}</span>
          </span>
        )}
        {action}
      </div>
    </div>
  );
}
