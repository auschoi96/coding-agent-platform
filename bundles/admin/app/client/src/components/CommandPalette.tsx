import { useState } from 'react';
import { useNavigate } from 'react-router';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '@databricks/appkit-ui/react';
import { ArrowRight, MessageSquare } from 'lucide-react';
import { COMMAND_PALETTE_DESTINATIONS } from '@/lib/navigation';

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAskAssistant: (prompt?: string) => void;
}

export function CommandPalette({ open, onOpenChange, onAskAssistant }: CommandPaletteProps) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');

  const handleOpenChange = (next: boolean) => {
    if (!next) setQuery('');
    onOpenChange(next);
  };

  const handleNavigate = (to: string) => {
    handleOpenChange(false);
    void navigate(to);
  };

  const handleAsk = () => {
    const trimmed = query.trim();
    handleOpenChange(false);
    onAskAssistant(trimmed || undefined);
  };

  const sections = ['Pages', 'Usage', 'Catalog', 'Evals', 'Changes'] as const;

  return (
    <CommandDialog
      open={open}
      onOpenChange={handleOpenChange}
      title="Search or ask"
      description="Jump to any page or ask the Command Center assistant."
    >
      <CommandInput
        placeholder="Search pages or ask a question…"
        value={query}
        onValueChange={setQuery}
        data-testid="command-palette-input"
      />
      <CommandList>
        <CommandEmpty>
          <div className="space-y-2 px-4 py-2 text-sm text-muted-foreground">
            <p>No matching page found.</p>
            <button
              type="button"
              onClick={handleAsk}
              className="inline-flex items-center gap-1.5 text-sm font-medium text-link hover:underline cursor-pointer"
            >
              <MessageSquare className="size-4" />
              <span>{query.trim() ? `Ask the assistant: "${query.trim()}"` : 'Ask the assistant'}</span>
            </button>
          </div>
        </CommandEmpty>

        <CommandGroup heading="Assistant">
          <CommandItem value={`ask the assistant ${query}`} onSelect={handleAsk} data-testid="command-palette-ask">
            <MessageSquare className="size-4 text-muted-foreground" />
            <span>{query.trim() ? `Ask the assistant: "${query.trim()}"` : 'Ask the assistant'}</span>
          </CommandItem>
        </CommandGroup>

        <CommandSeparator />

        {sections.map((section) => {
          const items = COMMAND_PALETTE_DESTINATIONS.filter((d) => d.section === section);
          if (items.length === 0) return null;
          return (
            <CommandGroup key={section} heading={section}>
              {items.map((dest) => (
                <CommandItem
                  key={dest.id}
                  value={`${dest.label} ${dest.keywords.join(' ')}`}
                  onSelect={() => handleNavigate(dest.to)}
                  data-testid={`command-palette-nav-${dest.id}`}
                >
                  <ArrowRight className="size-4 text-muted-foreground" />
                  <span>{dest.label}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          );
        })}
      </CommandList>
    </CommandDialog>
  );
}
