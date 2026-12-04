import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Badge, Button } from '@databricks/appkit-ui/react';
import { BookOpen, Compass, HelpCircle, RefreshCw, X } from 'lucide-react';
import { triggerRecheckSetup } from '@/components/GettingStartedCard';
import { triggerReplayTour } from '@/components/GuidedTour';
import { useKit } from '@/lib/kit';
import { GLOSSARY_TERMS, HELP_MENU_UI_COPY } from '../../../shared/tour-content';

export function HelpMenu() {
  const kit = useKit();
  const navigate = useNavigate();
  const location = useLocation();

  const [menuOpen, setMenuOpen] = useState(false);
  const [glossaryOpen, setGlossaryOpen] = useState(false);

  useEffect(() => {
    if ((!menuOpen && !glossaryOpen) || typeof window === 'undefined') return;
    const onKeyDown = (e: Event) => {
      const key = (e as KeyboardEvent).key;
      if (key === 'Escape') {
        if (glossaryOpen) {
          setGlossaryOpen(false);
        } else {
          setMenuOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menuOpen, glossaryOpen]);

  const handleReplayTour = () => {
    setMenuOpen(false);
    setGlossaryOpen(false);
    triggerReplayTour(kit.catalog, kit.user);
  };

  const handleRecheckSetup = () => {
    setMenuOpen(false);
    setGlossaryOpen(false);
    triggerRecheckSetup(kit.catalog, kit.user);
    if (location.pathname !== '/usage' || location.search !== '') {
      void navigate('/usage');
    }
  };

  const handleToggleGlossary = () => {
    setMenuOpen(false);
    setGlossaryOpen((prev) => !prev);
  };

  const glossaryEntries = Object.entries(GLOSSARY_TERMS);

  return (
    <div className="relative">
      <Button
        type="button"
        variant="outline"
        size="icon"
        className="size-8"
        aria-label={HELP_MENU_UI_COPY.buttonAriaLabel}
        aria-expanded={menuOpen}
        title={HELP_MENU_UI_COPY.buttonTitle}
        onClick={() => setMenuOpen((prev) => !prev)}
      >
        <HelpCircle className="size-4" />
      </Button>

      {menuOpen && (
        <>
          <div aria-hidden="true" className="fixed inset-0 z-30" onClick={() => setMenuOpen(false)} />
          <div
            role="menu"
            aria-label={HELP_MENU_UI_COPY.menuLabel}
            className="absolute right-0 top-10 z-40 w-64 rounded-lg border border-border bg-card p-1.5 shadow-lg space-y-0.5"
          >
            <div className="px-2.5 py-1.5 text-[11px] font-semibold text-muted-foreground border-b border-border/60 mb-1">
              {HELP_MENU_UI_COPY.menuLabel}
            </div>
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left text-xs hover:bg-muted/60 transition-colors"
              onClick={handleReplayTour}
            >
              <Compass className="size-3.5 mt-0.5 shrink-0 text-primary" />
              <div className="min-w-0">
                <div className="font-medium text-foreground">{HELP_MENU_UI_COPY.replayTourLabel}</div>
                <div className="text-[11px] text-muted-foreground">{HELP_MENU_UI_COPY.replayTourSub}</div>
              </div>
            </button>
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left text-xs hover:bg-muted/60 transition-colors"
              onClick={handleRecheckSetup}
            >
              <RefreshCw className="size-3.5 mt-0.5 shrink-0 text-primary" />
              <div className="min-w-0">
                <div className="font-medium text-foreground">{HELP_MENU_UI_COPY.recheckSetupLabel}</div>
                <div className="text-[11px] text-muted-foreground">{HELP_MENU_UI_COPY.recheckSetupSub}</div>
              </div>
            </button>
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left text-xs hover:bg-muted/60 transition-colors"
              onClick={handleToggleGlossary}
            >
              <BookOpen className="size-3.5 mt-0.5 shrink-0 text-primary" />
              <div className="min-w-0">
                <div className="font-medium text-foreground">{HELP_MENU_UI_COPY.glossaryLabel}</div>
                <div className="text-[11px] text-muted-foreground">{HELP_MENU_UI_COPY.glossarySub}</div>
              </div>
            </button>
          </div>
        </>
      )}

      {glossaryOpen && (
        <div
          role="dialog"
          aria-modal="false"
          aria-label={HELP_MENU_UI_COPY.glossaryDialogTitle}
          className="pointer-events-none fixed inset-x-0 top-16 bottom-4 z-50 flex justify-end px-4 sm:px-6"
        >
          <div className="pointer-events-auto flex h-full w-full max-w-md flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl">
            <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
              <div className="space-y-0.5 min-w-0">
                <h2 className="text-sm font-semibold text-foreground">{HELP_MENU_UI_COPY.glossaryDialogTitle}</h2>
                <p className="text-xs text-muted-foreground">{HELP_MENU_UI_COPY.glossaryDialogSubtitle}</p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7 shrink-0 text-muted-foreground"
                aria-label={HELP_MENU_UI_COPY.glossaryCloseButton}
                onClick={() => setGlossaryOpen(false)}
              >
                <X className="size-4" />
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-border/60 px-4 py-2">
              {glossaryEntries.map(([key, entry]) => (
                <div key={key} className="py-2.5 space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">{entry.term}</span>
                    <Badge variant="outline" className="text-[10px]">
                      {HELP_MENU_UI_COPY.glossaryWherePrefix} {entry.whereYouMeetIt}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">{entry.meaning}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
