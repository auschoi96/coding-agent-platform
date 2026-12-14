// Typed React app-state handoff between AssistantDrawer and StudyStudio (B2).
//
// Transfers StudyStepProposal strictly through in-memory React context — NEVER via URL query/hash
// parameters or any extension to `safeRelativeChangeUrl`.

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import type { StudySpecRevision, StudyStepProposal } from '../../../shared/study-types';

export type StudyProposalListener = (proposal: StudyStepProposal) => void;

export interface StudyProposalHandoffContextValue {
  activeStudy: StudySpecRevision | null;
  reviewProposalInStudio: (proposal: StudyStepProposal) => void;
  subscribeToProposals: (listener: StudyProposalListener) => () => void;
  setActiveStudySnapshot: (study: StudySpecRevision | null) => void;
  openInterviewPrompt: (prompt: string) => void;
}

const StudyProposalHandoffContext = createContext<StudyProposalHandoffContextValue | null>(null);

export interface StudyProposalHandoffProviderProps {
  children: ReactNode;
  onNavigateToStudio?: () => void;
  onOpenAssistantWithPrompt?: (prompt: string) => void;
}

export function StudyProposalHandoffProvider({
  children,
  onNavigateToStudio,
  onOpenAssistantWithPrompt,
}: StudyProposalHandoffProviderProps) {
  const [activeStudy, setActiveStudy] = useState<StudySpecRevision | null>(null);
  const listenerRef = useRef<StudyProposalListener | null>(null);
  const queuedProposalRef = useRef<StudyStepProposal | null>(null);

  const reviewProposalInStudio = useCallback(
    (proposal: StudyStepProposal) => {
      onNavigateToStudio?.();
      const listener = listenerRef.current;
      if (listener) {
        queuedProposalRef.current = null;
        listener(proposal);
      } else {
        queuedProposalRef.current = proposal;
      }
    },
    [onNavigateToStudio]
  );

  const subscribeToProposals = useCallback((listener: StudyProposalListener) => {
    listenerRef.current = listener;
    const queued = queuedProposalRef.current;
    if (queued) {
      queuedProposalRef.current = null;
      queueMicrotask(() => {
        if (listenerRef.current === listener) {
          listener(queued);
        }
      });
    }
    return () => {
      if (listenerRef.current === listener) {
        listenerRef.current = null;
      }
    };
  }, []);

  const setActiveStudySnapshot = useCallback((study: StudySpecRevision | null) => {
    setActiveStudy(study);
  }, []);

  const openInterviewPrompt = useCallback(
    (prompt: string) => {
      onOpenAssistantWithPrompt?.(prompt);
    },
    [onOpenAssistantWithPrompt]
  );

  const value = useMemo<StudyProposalHandoffContextValue>(
    () => ({
      activeStudy,
      reviewProposalInStudio,
      subscribeToProposals,
      setActiveStudySnapshot,
      openInterviewPrompt,
    }),
    [activeStudy, reviewProposalInStudio, subscribeToProposals, setActiveStudySnapshot, openInterviewPrompt]
  );

  return <StudyProposalHandoffContext.Provider value={value}>{children}</StudyProposalHandoffContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useStudyProposalHandoff(): StudyProposalHandoffContextValue | null {
  return useContext(StudyProposalHandoffContext);
}
