import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import {
  Avatar,
  AvatarFallback,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@databricks/appkit-ui/react';
import { BookOpen, Compass, Moon, RefreshCw, Sun, X } from 'lucide-react';
import { useTheme } from 'next-themes';
import { triggerRecheckSetup } from '@/components/GettingStartedCard';
import { triggerReplayTour } from '@/components/GuidedTour';
import { useKit } from '@/lib/kit';
import { GLOSSARY_TERMS, HELP_MENU_UI_COPY } from '../../../shared/tour-content';

function userInitials(user: string | null | undefined): string {
  if (!user) return 'U';
  const local = user.split('@')[0] ?? user;
  const parts = local.split(/[._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return local.slice(0, 2).toUpperCase();
}

export function AccountMenu() {
  const kit = useKit();
  const navigate = useNavigate();
  const location = useLocation();
  const { resolvedTheme, setTheme } = useTheme();
  const [glossaryOpen, setGlossaryOpen] = useState(false);

  const isDark = resolvedTheme === 'dark';

  useEffect(() => {
    if (!glossaryOpen || typeof window === 'undefined') return;
    const onKeyDown = (e: Event) => {
      if ((e as KeyboardEvent).key === 'Escape') {
        setGlossaryOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [glossaryOpen]);

  const handleReplayTour = () => {
    setGlossaryOpen(false);
    triggerReplayTour(kit.catalog, kit.user);
  };

  const handleRecheckSetup = () => {
    setGlossaryOpen(false);
    triggerRecheckSetup(kit.catalog, kit.user);
    if (location.pathname !== '/usage' || location.search !== '') {
      void navigate('/usage');
    }
  };

  const handleToggleTheme = () => {
    setTheme(isDark ? 'light' : 'dark');
  };

  const signedInNote = `${
    kit.user ? `Signed in as ${kit.user}` : 'Signed in'
  }: tables, config and deploy state are read as you, and an approval is inserted as you.`;

  const glossaryEntries = Object.entries(GLOSSARY_TERMS);

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Account, help, and theme menu"
            data-testid="account-menu-trigger"
            className="inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-xs font-medium text-text-on-muted hover:bg-accent transition-colors cursor-pointer"
          >
            <Avatar className="size-8">
              <AvatarFallback className="bg-muted text-xs font-medium text-text-on-muted">
                {userInitials(kit.user)}
              </AvatarFallback>
            </Avatar>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72 p-1.5" data-testid="account-menu-content">
          <DropdownMenuLabel className="px-2.5 py-2 font-normal space-y-1">
            <div className="text-xs font-medium text-foreground break-all">{kit.user ?? 'Signed in'}</div>
            <div className="text-xs text-muted-foreground leading-relaxed">{signedInNote}</div>
          </DropdownMenuLabel>

          <DropdownMenuSeparator />

          <DropdownMenuLabel className="px-2.5 py-1 text-xs font-medium text-muted-foreground">
            {HELP_MENU_UI_COPY.menuLabel}
          </DropdownMenuLabel>
          <DropdownMenuItem onSelect={handleReplayTour} className="items-start gap-2.5 px-2.5 py-2 cursor-pointer">
            <Compass className="size-4 mt-0.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">{HELP_MENU_UI_COPY.replayTourLabel}</div>
              <div className="text-xs text-muted-foreground">{HELP_MENU_UI_COPY.replayTourSub}</div>
            </div>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={handleRecheckSetup} className="items-start gap-2.5 px-2.5 py-2 cursor-pointer">
            <RefreshCw className="size-4 mt-0.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">{HELP_MENU_UI_COPY.recheckSetupLabel}</div>
              <div className="text-xs text-muted-foreground">{HELP_MENU_UI_COPY.recheckSetupSub}</div>
            </div>
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => setGlossaryOpen((prev) => !prev)}
            className="items-start gap-2.5 px-2.5 py-2 cursor-pointer"
          >
            <BookOpen className="size-4 mt-0.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">{HELP_MENU_UI_COPY.glossaryLabel}</div>
              <div className="text-xs text-muted-foreground">{HELP_MENU_UI_COPY.glossarySub}</div>
            </div>
          </DropdownMenuItem>

          <DropdownMenuSeparator />

          <DropdownMenuItem
            onSelect={handleToggleTheme}
            className="items-center gap-2.5 px-2.5 py-2 cursor-pointer"
            data-testid="account-menu-theme-toggle"
          >
            {isDark ? (
              <Sun className="size-4 shrink-0 text-muted-foreground" />
            ) : (
              <Moon className="size-4 shrink-0 text-muted-foreground" />
            )}
            <span className="text-xs font-medium text-foreground">
              {isDark ? 'Switch to light theme' : 'Switch to dark theme'}
            </span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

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
                className="size-8 shrink-0 text-muted-foreground"
                aria-label={HELP_MENU_UI_COPY.glossaryCloseButton}
                onClick={() => setGlossaryOpen(false)}
              >
                <X className="size-4" />
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-rule px-4 py-2">
              {glossaryEntries.map(([key, entry]) => (
                <div key={key} className="py-2.5 space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">{entry.term}</span>
                    <Badge variant="outline" className="text-xs">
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
    </>
  );
}
