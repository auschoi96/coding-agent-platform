import { useEffect, useRef, useState } from 'react';
import { AssistantApiError, streamAssistantChat } from '@/lib/assistant';
import { AUTH_FAILURE_EVENT } from '@/lib/kit';
import { validateStep7ArmsPlanClient } from '@/lib/studies';
import type { StudyArmsPlan, StudySpecRevision } from '../../../../shared/study-types';

// Proposals live only in this revision. A human reviews the setup before locking.
export function useGuidedPlan(study: StudySpecRevision, catalog?: string) {
  const [proposal, setProposal] = useState<StudyArmsPlan | null>(null);
  const [question, setQuestion] = useState('');
  const [working, setWorking] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    function reset() {
      active.current?.abort();
      active.current = null;
      setWorking(false);
      setQuestion('');
      setProposal(null);
    }
    window.addEventListener(AUTH_FAILURE_EVENT, reset);
    return () => {
      active.current?.abort();
      window.removeEventListener(AUTH_FAILURE_EVENT, reset);
    };
  }, [study.study_id, study.revision_num]);

  async function propose(answer = '') {
    if (active.current || study.status !== 'card_locked' || study.subject.byo_runtime) return;
    const controller = new AbortController();
    active.current = controller;
    setWorking(true);
    setQuestion('');
    try {
      let plan: StudyArmsPlan | undefined;
      let done = false;
      let reply = '';
      await streamAssistantChat({
        message: [
          'Prepare a run setup using the saved goal, locked criteria and available workspace settings. Use get_study_state for step 7, then propose_study_step for step 7. Keep the current agent and change only the requested feature. If a material choice is missing, ask one brief plain-language question with choices. Do not launch or save anything.',
          answer && 'My clarification: ' + answer,
        ]
          .filter(Boolean)
          .join('\n'),
        pageContext: { pathname: '/evals', studio: { studyId: study.study_id, revision: study.revision_num, step: 7 } },
        signal: controller.signal,
        onEvent(e) {
          if (controller.signal.aborted || done) return;
          if (e.type === 'error') throw new AssistantApiError(e.error, e.status ?? 500, e.nextAction);
          if (e.type === 'study_step_proposal') {
            const p = e.proposal;
            if (
              plan ||
              p.step !== 7 ||
              p.field !== 'arms_plan' ||
              p.studyId !== study.study_id ||
              p.expectedRevision !== study.revision_num ||
              p.persisted !== false
            )
              throw new Error('The proposal did not match this study. Refresh before continuing.');
            const valid = validateStep7ArmsPlanClient(
              study,
              p.payload,
              study.metrics,
              study.claims_matrix,
              study.environment,
              catalog
            );
            if (!valid.ok) throw new Error(valid.errors[0] || 'The setup needs clarification.');
            plan = p.payload;
          }
          if (e.type === 'done') {
            done = true;
            reply = e.message.text;
          }
        },
      });
      if (controller.signal.aborted) return;
      if (done && plan) setProposal(plan);
      else setQuestion(done && reply ? reply : 'Which coding agent and change should I test?');
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof AssistantApiError && [401, 403].includes(e.status))
        window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
      else setQuestion(e instanceof Error ? e.message : 'Couldn’t prepare this setup. Please try again.');
    } finally {
      if (active.current === controller) {
        active.current = null;
        setWorking(false);
      }
    }
  }
  return { proposal, propose, working, question, stop: () => active.current?.abort() };
}
