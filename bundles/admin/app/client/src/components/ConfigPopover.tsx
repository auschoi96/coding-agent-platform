import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { escapeInvisibleChars, splitBreakableIdentifierKeyed } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  buildConfigPopoverModel,
  formatConfigDiffLabel,
  type ConfigDiffField,
  type ConfigVersionRow,
} from '../../../shared/evals-config-version';

const MONO_FIELDS = new Set<ConfigDiffField>(['model', 'configured_primary_model', 'policy_digest', 'kit_commit']);

export interface ConfigPopoverProps {
  config: ConfigVersionRow;
  baselineConfig?: ConfigVersionRow | null;
  label?: string;
  onFilterByConfig?: (config: ConfigVersionRow) => void;
  className?: string;
  triggerTestId?: string;
  align?: 'left' | 'right';
  defaultOpen?: boolean;
}

export function ConfigPopover({
  config,
  baselineConfig = null,
  label,
  onFilterByConfig,
  className,
  triggerTestId,
  align = 'left',
  defaultOpen = false,
}: ConfigPopoverProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const model = buildConfigPopoverModel(config, baselineConfig);
  const displayLabel = label?.trim() || model.versionName;
  const baselineName = baselineConfig?.config_version_name?.trim() || null;

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const popoverWidth = 360;
      const estimatedHeight = popoverRef.current?.offsetHeight ?? 440;
      const margin = 12;
      let left = align === 'right' ? rect.right - popoverWidth : rect.left;
      left = Math.max(margin, Math.min(left, window.innerWidth - popoverWidth - margin));
      let top = rect.bottom + 8;
      if (top + estimatedHeight > window.innerHeight - margin && rect.top - estimatedHeight - 8 >= margin) {
        top = rect.top - estimatedHeight - 8;
      } else if (top + estimatedHeight > window.innerHeight - margin) {
        top = Math.max(margin, window.innerHeight - estimatedHeight - margin);
      }
      setCoords({ top, left });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, align]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (
        containerRef.current &&
        !containerRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const diffLabels = model.diffFields.map((f) => formatConfigDiffLabel(f));
  const diffSummary =
    baselineName && diffLabels.length > 0
      ? `Differs from ${baselineName} in ${diffLabels.length === 1 ? 'one thing' : `${diffLabels.length} things`}: ${diffLabels.join(', ')}.`
      : null;
  const seenParts: string[] = [];
  if (model.firstSeenDate) seenParts.push(`First seen ${model.firstSeenDate}`);
  seenParts.push(`used in ${model.measurementCount} ${model.measurementCount === 1 ? 'measurement' : 'measurements'}`);

  const popoverNode = open ? (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={`Configuration version ${model.versionName}`}
      data-testid="config-popover"
      onClick={(ev) => ev.stopPropagation()}
      style={coords ? { position: 'fixed', top: `${coords.top}px`, left: `${coords.left}px` } : undefined}
      className={cn(
        coords
          ? 'z-50 w-[360px] max-w-[92vw] rounded-xl border border-border bg-card p-4 text-left text-xs text-foreground shadow-xl space-y-3'
          : 'absolute top-full z-40 mt-2 w-[360px] max-w-[92vw] rounded-xl border border-border bg-card p-4 text-left text-xs text-foreground shadow-lg space-y-3',
        !coords && (align === 'right' ? 'right-0' : 'left-0')
      )}
    >
      <div className="space-y-1.5">
        <div className="flex items-start justify-between gap-2">
          <div
            className="font-semibold text-sm text-foreground leading-snug break-words"
            data-testid="config-popover-title"
          >
            {escapeInvisibleChars(model.versionName)}
          </div>
          <button
            type="button"
            aria-label="Close configuration details"
            onClick={() => setOpen(false)}
            className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground cursor-pointer"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            Configuration version
          </span>
          {model.shortFingerprint && (
            <span className="font-mono text-[11px] text-muted-foreground" title={model.fingerprint}>
              #{model.shortFingerprint.slice(0, 6)}
            </span>
          )}
        </div>
      </div>

      <dl className="divide-y divide-rule border-t border-b border-rule" data-testid="config-popover-fields">
        {model.rows.map((row) => (
          <div
            key={row.field}
            data-testid={`config-popover-row-${row.field}`}
            className="grid grid-cols-[120px_minmax(0,1fr)] items-baseline gap-2 py-1.5"
          >
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className="flex flex-wrap items-center gap-1.5 min-w-0 text-foreground">
              <span className={cn('break-all', MONO_FIELDS.has(row.field) && 'font-mono text-[11px]')}>
                {escapeInvisibleChars(row.value)}
              </span>
              {row.differsFromBaseline && (
                <span
                  data-testid={`config-popover-changed-${row.field}`}
                  className="inline-flex items-center rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground"
                >
                  Changed
                </span>
              )}
            </dd>
          </div>
        ))}
      </dl>

      <div className="space-y-1.5 text-xs text-muted-foreground leading-relaxed">
        <p>
          {diffSummary ? `${escapeInvisibleChars(diffSummary)} ` : ''}
          {`${seenParts.join(', ')}.`}
        </p>
        {onFilterByConfig && (
          <div>
            <button
              type="button"
              data-testid="config-popover-filter-link"
              onClick={() => {
                setOpen(false);
                onFilterByConfig(config);
              }}
              className="font-medium text-link underline underline-offset-4 hover:opacity-80 cursor-pointer"
            >
              See measurements with this configuration
            </button>
          </div>
        )}
      </div>
    </div>
  ) : null;

  const labelSegments = splitBreakableIdentifierKeyed(displayLabel);
  const breakableLabel = labelSegments.map((seg, idx) => (
    <Fragment key={seg.key}>
      {seg.text}
      {idx < labelSegments.length - 1 ? <wbr /> : null}
    </Fragment>
  ));

  return (
    <span ref={containerRef} className={cn('relative inline-flex items-baseline max-w-full min-w-0', className)}>
      <button
        ref={triggerRef}
        type="button"
        data-testid={triggerTestId ?? `config-popover-trigger-${config.run_id}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={(ev) => {
          ev.stopPropagation();
          setOpen((v) => !v);
        }}
        className="max-w-full text-left underline decoration-dotted decoration-muted-foreground/60 underline-offset-4 hover:decoration-solid hover:text-link cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring whitespace-normal [overflow-wrap:anywhere]"
      >
        {breakableLabel}
      </button>

      {popoverNode && (typeof document !== 'undefined' ? createPortal(popoverNode, document.body) : popoverNode)}
    </span>
  );
}
