import { useEffect, useRef, useState } from 'react';
import { AssistantApiError, formatUsageFooter, streamAssistantChat } from '@/lib/assistant';
import { AUTH_FAILURE_EVENT } from '@/lib/kit';
import type { StudyTaskFilesProposal } from '../../../../shared/assistant-types';

// GuidedSetup is keyed by user, study and revision. Keep successful drafts in memory
// while switching tasks or retrying. Only a complete turn can replace one.
export function useTaskDraft(studyId: string, revision: number) {
  const [drafts, setDrafts] = useState(new Map<string, { proposal: StudyTaskFilesProposal; cost: string }>());
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [authEpoch, setAuthEpoch] = useState(0);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    const reset = () => {
      request.current?.abort();
      request.current = null;
      setWorking(false);
      setDrafts(new Map());
      setError(null);
      // Drop any draft references and dialogs retained by the upload editor.
      setAuthEpoch((prev) => prev + 1);
    };
    window.addEventListener(AUTH_FAILURE_EVENT, reset);
    return () => {
      window.removeEventListener(AUTH_FAILURE_EVENT, reset);
      request.current?.abort();
    };
  }, [studyId, revision]);

  async function draft(taskSlug: string) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setWorking(true);
    setError(null);
    let proposal: StudyTaskFilesProposal | undefined;
    let done = false;
    try {
      await streamAssistantChat({
        studyTaskSlug: taskSlug,
        message: `Draft synthetic Harbor test files for the planned task ${taskSlug} using the locked criteria.`,
        pageContext: { pathname: '/evals', studio: { studyId, revision, step: 5 } },
        signal: controller.signal,
        onEvent(event) {
          if (controller.signal.aborted || done) return;
          if (event.type === 'error') throw new AssistantApiError(event.error, event.status ?? 500, event.nextAction);
          if (event.type === 'study_task_proposal') {
            const p = event.proposal;
            if (proposal || p?.studyId !== studyId || p.expectedRevision !== revision || p.taskSlug !== taskSlug)
              throw new Error(
                'The response did not match this task and study revision. Check the saved plan and retry.'
              );
            if (
              !Array.isArray(p.files) ||
              !p.files.length ||
              !p.files.every((f) => typeof f?.path === 'string' && f.path && typeof f.content === 'string')
            )
              throw new Error('The assistant returned incomplete task files. Try again.');
            proposal = p;
          }
          if (event.type === 'done') {
            done = true;
            if (!proposal) throw new Error('No validated task files were returned. Try again or upload task files.');
            const result = { proposal, cost: formatUsageFooter(event.usage).costLabel };
            setDrafts((prev) => new Map(prev).set(taskSlug, result));
          }
        },
      });
      if (!done) throw new Error('The response ended early. Try drafting again.');
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof AssistantApiError && (e.status === 401 || e.status === 403)) {
        window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
      } else {
        setError(
          e instanceof AssistantApiError
            ? [e.message, e.nextAction].filter(Boolean).join(' ')
            : e instanceof Error
              ? e.message
              : 'Could not draft tests. Try again.'
        );
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setWorking(false);
      }
    }
  }

  return {
    draft,
    drafts,
    working,
    error,
    authEpoch,
    clearError: () => setError(null),
    stop: () => request.current?.abort(),
  };
}
