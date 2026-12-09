import { useSyncExternalStore } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { RefreshCw } from 'lucide-react';
import { isBuildStale, subscribeStaleBuild } from '@/lib/build-guard';
import { STALE_CLIENT_BANNER_MESSAGE } from '../../../shared/build-guard';

/**
 * Non-dismissable top banner shown whenever the server reports a newer client
 * build ID than the one this browser tab loaded with.
 */
export function StaleBuildBanner({ onReload }: { onReload?: () => void }) {
  const stale = useSyncExternalStore(subscribeStaleBuild, isBuildStale, () => false);
  if (!stale) return null;

  const handleReload = onReload ?? (() => window.location.reload());

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-testid="stale-build-banner"
      className="sticky top-0 z-50 flex flex-wrap items-center justify-between gap-3 border-b border-warning/60 bg-warning/15 px-4 py-2.5 text-sm text-foreground md:px-8"
    >
      <span className="font-medium">{STALE_CLIENT_BANNER_MESSAGE}</span>
      <Button type="button" size="sm" variant="default" data-testid="stale-build-reload-btn" onClick={handleReload}>
        <RefreshCw className="size-3.5 mr-1.5" aria-hidden="true" />
        Reload
      </Button>
    </div>
  );
}
