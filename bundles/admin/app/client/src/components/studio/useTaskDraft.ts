import { useEffect, useRef, useState } from 'react';
import { AssistantApiError, formatUsageFooter, streamAssistantChat } from '@/lib/assistant';
import { AUTH_FAILURE_EVENT } from '@/lib/kit';
import type { StudyTaskFilesProposal } from '../../../../shared/assistant-types';

// GuidedSetup is keyed by user, study and revision. Keep successful drafts in memory
// while switching tasks or retrying. Only a complete turn can replace one.
export function useTaskDraft(studyId: string, revision: number) {
  const [drafts, setDrafts] = useState(new Map<string, { proposal: StudyTaskFilesProposal; cost: string }>());
  const [errors, setErrors] = useState(new Map<string, string>());
  const [progress, setProgress] = useState<{ slug: string; index: number; total: number } | null>(null);
  const [authEpoch, setAuthEpoch] = useState(0);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    const reset = () => {
      request.current?.abort();
      request.current = null;
      setProgress(null);
      setDrafts(new Map());
      setErrors(new Map());
      // Drop any draft references and dialogs retained by the upload editor.
      setAuthEpoch((prev) => prev + 1);
    };
    window.addEventListener(AUTH_FAILURE_EVENT, reset);
    return () => {
      window.removeEventListener(AUTH_FAILURE_EVENT, reset);
      request.current?.abort();
    };
  }, [studyId, revision]);

  async function draft(taskSlugs: string[]): Promise<boolean> {
    if (request.current || !taskSlugs.length) return false;
    const controller = new AbortController();
    request.current = controller;
    const queue = [...new Set(taskSlugs)];
    try {
      for (const [index, slug] of queue.entries()) {
        if (controller.signal.aborted) return false;
        setProgress({ slug, index: index + 1, total: queue.length });
        setErrors((prev) => {
          const next = new Map(prev);
          next.delete(slug);
          return next;
        });
        try {
          await draftOne(slug, controller);
        } catch (e) {
          if (controller.signal.aborted) return false;
          if (e instanceof AssistantApiError && (e.status === 401 || e.status === 403)) {
            window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
            return false;
          }
          const message =
            e instanceof AssistantApiError
              ? [e.message, e.nextAction].filter(Boolean).join(' ')
              : e instanceof Error
                ? e.message
                : 'Could not draft tests. Try again.';
          setErrors((prev) => new Map(prev).set(slug, message));
          // Stop the queue on a stale study, throttling or an unavailable service.
          if (e instanceof TypeError || (e instanceof AssistantApiError && e.status !== 422)) return false;
        }
      }
      return !controller.signal.aborted;
    } finally {
      if (request.current === controller) {
        request.current = null;
        setProgress(null);
      }
    }
  }

  async function draftOne(taskSlug: string, controller: AbortController) {
    let proposal: StudyTaskFilesProposal | undefined;
    let done = false;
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
            throw new Error('The response did not match this task and study revision. Check the saved plan and retry.');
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
  }

  return {
    draft,
    drafts,
    working: progress !== null,
    progress,
    errors,
    authEpoch,
    stop: () => request.current?.abort(),
  };
}
