import type { ReactNode } from 'react';
import { Alert } from '@databricks/appkit-ui/react';
import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { cn } from '@/lib/utils';

export type BannerVariant = 'risk' | 'caution' | 'info' | 'success';

const BANNER_CLASS: Record<BannerVariant, string> = {
  risk: 'border-destructive-line bg-destructive-subtle text-destructive',
  caution: 'border-warning-line bg-warning-subtle text-foreground',
  info: 'border-info-line bg-info-subtle text-foreground',
  success: 'border-success-line bg-success-subtle text-foreground',
};

const TITLE_CLASS: Record<BannerVariant, string> = {
  risk: 'text-destructive',
  caution: 'text-foreground',
  info: 'text-foreground',
  success: 'text-foreground',
};

function bannerIcon(variant: BannerVariant): ReactNode {
  if (variant === 'risk') {
    return <AlertTriangle className="size-4 shrink-0 text-destructive mt-0.5" aria-hidden="true" />;
  }
  if (variant === 'caution') {
    return <AlertTriangle className="size-4 shrink-0 text-warning-foreground mt-0.5" aria-hidden="true" />;
  }
  if (variant === 'success') {
    return <CheckCircle2 className="size-4 shrink-0 text-success mt-0.5" aria-hidden="true" />;
  }
  return <Info className="size-4 shrink-0 text-link mt-0.5" aria-hidden="true" />;
}

/**
 * Kit §6 Banner: tint background, matching border, icon, ONE bold sentence in
 * sentence case (never all caps), optional supporting detail, and at most one
 * action. Risk banners are never collapsible and always stay expanded.
 */
export function KitBanner({
  variant,
  title,
  action,
  icon,
  children,
  className,
  titleAttr,
  testId,
}: {
  variant: BannerVariant;
  /** One bold sentence in sentence case (never all caps). */
  title: ReactNode;
  /** At most one action control (e.g. a secondary/outlined button or link). */
  action?: ReactNode;
  icon?: ReactNode;
  children?: ReactNode;
  className?: string;
  titleAttr?: string;
  testId?: string;
}) {
  return (
    <Alert
      variant={variant === 'risk' ? 'destructive' : 'default'}
      role={variant === 'risk' ? 'alert' : 'status'}
      data-testid={testId}
      data-banner-variant={variant}
      data-collapsible="false"
      title={titleAttr}
      className={cn(
        '!flex items-start justify-between gap-3 rounded-[10px] border px-4 py-3 text-sm [&>svg]:static [&>svg]:translate-y-0',
        BANNER_CLASS[variant],
        className
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        {icon ?? bannerIcon(variant)}
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className={cn('text-sm font-semibold leading-snug break-words', TITLE_CLASS[variant])}>{title}</div>
          {children && <div className="text-xs leading-relaxed break-words">{children}</div>}
        </div>
      </div>
      {action && <div className="shrink-0 self-center">{action}</div>}
    </Alert>
  );
}
