import { useSearchParams } from 'react-router';
import { cn } from '@/lib/utils';
import type { HubTabDef } from '@/lib/navigation';

/**
 * Underline hub navigation using the `?view=` query parameter (B10: never `?tab=`,
 * so wrapped legacy pages like Parts and Benchmarks keep their own `?tab=`).
 * Active item carries a 2px Lava underline (`border-brand`) and Navy 900 text (`text-foreground`).
 */
export function HubTabs({
  tabs,
  activeView,
  ariaLabel,
  tabParams,
}: {
  tabs: readonly HubTabDef[];
  activeView: string;
  ariaLabel: string;
  tabParams?: (current: URLSearchParams, target: string) => URLSearchParams;
}) {
  const [searchParams, setSearchParams] = useSearchParams();

  const selectView = (tab: HubTabDef) => {
    if (tab.view === activeView) return;
    if (tabParams) {
      setSearchParams(tabParams(searchParams, tab.view));
      return;
    }
    const next = new URLSearchParams(searchParams);
    if (tab.isDefault) {
      next.delete('view');
    } else {
      next.set('view', tab.view);
    }
    setSearchParams(next, { replace: true });
  };

  return (
    <nav
      aria-label={ariaLabel}
      className="mb-5 flex flex-wrap items-center gap-x-4 border-b border-border sm:gap-x-6"
      data-testid="hub-tabs"
    >
      {tabs.map((tab) => {
        const selected = tab.view === activeView;
        return (
          <button
            key={tab.view}
            type="button"
            aria-current={selected ? 'page' : undefined}
            data-hub-tab={tab.view}
            onClick={() => selectView(tab)}
            className={cn(
              'relative -mb-px inline-flex h-10 items-center border-b-2 px-0.5 text-[13px] transition-colors cursor-pointer whitespace-nowrap sm:text-sm',
              selected
                ? 'border-brand font-medium text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            {tab.label}
          </button>
        );
      })}
    </nav>
  );
}
