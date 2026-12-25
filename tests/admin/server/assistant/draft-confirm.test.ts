import { describe, expect, it } from 'vitest';
import { ASSISTANT_DRAFT_ACTIONS, type AssistantDraftAction } from '@app/shared/assistant-types';
import { sha256Hex } from '@app/server/input-edits';
import {
  DRAFT_EXPIRED_ERROR,
  DRAFT_PROPOSAL_TTL_MS,
  DRAFT_REPLAY_ERROR,
  DraftConfirmStore,
  type SignDraftProposalInput,
  VALID_ACTIONS,
} from '@app/server/assistant/draft-confirm';

describe('DraftConfirmStore (ephemeral HMAC-SHA256 & replay protection)', () => {
  it('verifies a valid proposal exactly once and rejects replay', () => {
    const clock = 1_700_000_000_000;
    const store = new DraftConfirmStore({ now: () => clock });

    const proposal = store.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-123',
      action: 'adopt',
      changeId: 'chg-adopt-1',
      summary: 'Adopt benchmark task foo into suite',
      touchesAccess: false,
      params: { primaryExampleId: 'ex-1', genId: 'gen-1', taskSlug: 'foo', workType: 'bugfix' },
    });

    expect(proposal.action).toBe('adopt');
    expect(proposal.changeId).toBe('chg-adopt-1');
    expect(proposal.touchesAccess).toBe(false);
    expect(Date.parse(proposal.expiresAt)).toBe(clock + DRAFT_PROPOSAL_TTL_MS);

    // First confirmation succeeds.
    const first = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-123');
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.proposal.userId).toBe('alice@example.com');
      expect(first.proposal.changeId).toBe('chg-adopt-1');
      expect(first.proposal.params).toEqual(proposal.params);
    }

    // Second confirmation with the same token (replay) fails.
    const replay = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-123');
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.status).toBe(409);
    }
  });

  it('rejects confirmation by a different userId or sessionId with 403', () => {
    const store = new DraftConfirmStore();
    const proposal = store.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-1',
      action: 'promote_baseline',
      changeId: 'chg-promote-1',
      summary: 'Promote baseline run',
      touchesAccess: false,
      params: { runId: 'job-123', acceptedOn: '2026-11-30', reason: 'clean pass' },
    });

    const wrongUser = store.verifyDraftProposal(proposal.proposalToken, 'bob@example.com', 'sess-1');
    expect(wrongUser.ok).toBe(false);
    if (!wrongUser.ok) {
      expect(wrongUser.status).toBe(403);
    }

    const wrongSession = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-other');
    expect(wrongSession.ok).toBe(false);
    if (!wrongSession.ok) {
      expect(wrongSession.status).toBe(403);
    }

    // Nonce was NOT consumed by failed checks, so Alice on sess-1 can still confirm once.
    const valid = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-1');
    expect(valid.ok).toBe(true);
  });

  it('returns HTTP 410 with exact message when expired or when server restarts with a new ephemeral key', () => {
    let clock = 1_700_000_000_000;
    const storeBeforeRestart = new DraftConfirmStore({ now: () => clock });
    const proposal = storeBeforeRestart.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-1',
      action: 'promote_baseline',
      changeId: 'chg-base-1',
      summary: 'Promote run job-123',
      touchesAccess: false,
      params: { runId: 'job-123', acceptedOn: '2026-11-30', reason: 'clean pass' },
    });

    // Simulate app restart (new store -> new random ephemeral HMAC key).
    const storeAfterRestart = new DraftConfirmStore({ now: () => clock });
    const afterRestart = storeAfterRestart.verifyDraftProposal(proposal.proposalToken, 'alice@example.com');
    expect(afterRestart).toEqual({
      ok: false,
      status: 410,
      error: DRAFT_EXPIRED_ERROR,
    });
    expect(afterRestart.ok ? '' : afterRestart.error).toBe(
      'Draft confirmation expired — ask the assistant to propose it again'
    );

    // Advance clock past 10-minute TTL on original store.
    clock += DRAFT_PROPOSAL_TTL_MS + 1;
    const expired = storeBeforeRestart.verifyDraftProposal(proposal.proposalToken, 'alice@example.com');
    expect(expired).toEqual({
      ok: false,
      status: 410,
      error: 'Draft confirmation expired — ask the assistant to propose it again',
    });
  });

  it('rejects tampered payloads and malformed tokens', () => {
    const store = new DraftConfirmStore();
    const proposal = store.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-1',
      action: 'adopt',
      changeId: 'chg-1',
      summary: 'Adopt task',
      touchesAccess: false,
      params: { taskSlug: 'task-a' },
    });

    const [, sig] = proposal.proposalToken.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({
        v: 1,
        nonce: '0123456789abcdef0123456789abcdef',
        userId: 'alice@example.com',
        sessionId: 'sess-1',
        action: 'set_model_service_users',
        changeId: 'chg-forged',
        summary: 'Forged',
        touchesAccess: true,
        params: { principals: ['everyone'] },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      'utf8'
    ).toString('base64url');

    const tampered = store.verifyDraftProposal(`${forgedPayload}.${sig}`, 'alice@example.com');
    expect(tampered).toEqual({
      ok: false,
      status: 410,
      error: 'Draft confirmation expired — ask the assistant to propose it again',
    });

    const malformed = store.verifyDraftProposal('not-even-a-token', 'alice@example.com');
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.status).toBe(400);
    }
  });

  it('tracks in-flight confirms: blocks concurrent replay, releases on failure, and consumes on commit', () => {
    const store = new DraftConfirmStore();
    const proposal = store.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-1',
      action: 'adopt',
      changeId: 'chg-inflight',
      summary: 'Adopt task',
      touchesAccess: false,
      params: { primaryExampleId: 'ex-1', genId: 'gen-1' },
    });

    const first = store.beginDraftConfirm(proposal.proposalToken, 'alice@example.com');
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected ok');

    // Concurrent confirm while first is in flight is refused with 409.
    const concurrent = store.beginDraftConfirm(proposal.proposalToken, 'alice@example.com');
    expect(concurrent).toEqual({
      ok: false,
      status: 409,
      error: DRAFT_REPLAY_ERROR,
    });

    // Release on transient failure lets a retry succeed.
    first.release();
    const retry = store.beginDraftConfirm(proposal.proposalToken, 'alice@example.com');
    expect(retry.ok).toBe(true);
    if (!retry.ok) throw new Error('expected retry ok');

    // Commit permanently consumes the nonce.
    retry.commit();
    const afterCommit = store.beginDraftConfirm(proposal.proposalToken, 'alice@example.com');
    expect(afterCommit).toEqual({
      ok: false,
      status: 409,
      error: DRAFT_REPLAY_ERROR,
    });
  });

  it('binds editsJson, installedDigest, baseRelease, diffLines, kitYamlHasComments, and touchesAccess in HMAC for edit_inputs & set_harness_models', () => {
    const store = new DraftConfirmStore();
    const baseRelease = 'a'.repeat(64);
    const installedDigest = 'b'.repeat(64);
    const editsJson = JSON.stringify([
      { file: 'kit.yaml', op: 'add_unique', path: ['terraform', 'model_service_users'], value: 'bob@example.com' },
    ]);
    const diffLines = [
      {
        file: 'kit.yaml',
        path: 'terraform.model_service_users',
        op: 'add_unique' as const,
        oldValue: ['alice@example.com'],
        newValue: ['alice@example.com', 'bob@example.com'],
        accessImpact: true,
      },
    ];

    const proposal = store.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-edit',
      action: 'edit_inputs',
      displayAction: 'set_model_service_users',
      changeId: 'chg-edit-1',
      summary: 'Edit kit.yaml (1 change)',
      touchesAccess: true,
      params: { changeId: 'chg-edit-1', files: ['kit.yaml'], opCount: 1 },
      editsJson,
      installedDigest,
      baseRelease,
      diffLines,
      kitYamlHasComments: true,
    });

    expect(proposal.displayAction).toBe('set_model_service_users');
    expect(proposal.diffLines).toEqual(diffLines);
    expect(proposal.kitYamlHasComments).toBe(true);
    expect(proposal.installedDigest).toBe(installedDigest);
    expect(proposal.baseRelease).toBe(baseRelease);

    const verified = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-edit');
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.proposal.editsJson).toBe(editsJson);
      expect(verified.proposal.installedDigest).toBe(installedDigest);
      expect(verified.proposal.baseRelease).toBe(baseRelease);
      expect(verified.proposal.diffLines).toEqual(diffLines);
      expect(verified.proposal.kitYamlHasComments).toBe(true);
      expect(verified.proposal.touchesAccess).toBe(true);
    }

    // Tampering with editsJson or installedDigest breaks HMAC
    const [payloadB64, sigB64] = proposal.proposalToken.split('.');
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>;
    const tamperedB64 = Buffer.from(JSON.stringify({ ...decoded, installedDigest: 'c'.repeat(64) }), 'utf8').toString(
      'base64url'
    );
    const tampered = store.verifyDraftProposal(`${tamperedB64}.${sigB64}`, 'alice@example.com', 'sess-edit');
    expect(tampered).toEqual({ ok: false, status: 410, error: DRAFT_EXPIRED_ERROR });

    // Refuses signing edit_inputs without non-empty SHA-256 installedDigest or diffLines
    expect(() =>
      store.signDraftProposal({
        userId: 'alice@example.com',
        sessionId: 'sess-edit',
        action: 'edit_inputs',
        changeId: 'chg-no-digest',
        summary: 'Edit',
        touchesAccess: false,
        params: {},
        editsJson,
        installedDigest: '',
        baseRelease,
        diffLines,
        kitYamlHasComments: false,
      })
    ).toThrow(/installedDigest SHA-256 is required/i);

    expect(() =>
      store.signDraftProposal({
        userId: 'alice@example.com',
        sessionId: 'sess-edit',
        action: 'set_harness_models',
        changeId: 'chg-no-diff',
        summary: 'Set models',
        touchesAccess: false,
        params: {},
        editsJson: JSON.stringify({ agent: 'CODING_AGENT_CODEX', model_services: ['cat.cap_gateway.coding_codex'] }),
        installedDigest,
        baseRelease,
        diffLines: [],
        kitYamlHasComments: false,
      })
    ).toThrow(/non-empty diffLines are required/i);
  });

  it('requires strict acknowledgedRisks === true on offer_system_ai_model confirmation and preserves nonce on unacknowledged attempts', () => {
    const secret = Buffer.from('0123456789abcdef0123456789abcdef');
    const store = new DraftConfirmStore({ secret });
    const baseRelease = 'a'.repeat(64);
    const installedDigest = 'b'.repeat(64);
    const editsJson = JSON.stringify({
      agent: 'CODING_AGENT_CLAUDE_CODE',
      model: 'system.ai.databricks-claude-sonnet-4-5',
      acknowledged_risks: true,
    });
    const diffLines = [
      {
        file: 'coding-agent-config.json',
        path: 'enabled_agents[CODING_AGENT_CLAUDE_CODE].config.models.model_services',
        op: 'add_unique' as const,
        oldValue: ['cat.cap_gateway.coding_default'],
        newValue: ['cat.cap_gateway.coding_default', 'system.ai.databricks-claude-sonnet-4-5'],
        accessImpact: false,
      },
    ];

    expect(() =>
      store.signDraftProposal({
        userId: 'alice@example.com',
        sessionId: 'sess-sysai',
        action: 'offer_system_ai_model',
        changeId: 'chg-offer-bad-safety',
        summary: 'Offer model',
        touchesAccess: false,
        isSafetyControl: false,
        params: {},
        editsJson,
        installedDigest,
        baseRelease,
        diffLines,
        kitYamlHasComments: false,
      })
    ).toThrow(/isSafetyControl: true/);

    const proposal = store.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-sysai',
      action: 'offer_system_ai_model',
      changeId: 'chg-offer-1',
      summary: 'Offer direct system.ai model',
      touchesAccess: false,
      params: { agent: 'CODING_AGENT_CLAUDE_CODE', model: 'system.ai.databricks-claude-sonnet-4-5' },
      editsJson,
      installedDigest,
      baseRelease,
      diffLines,
      kitYamlHasComments: false,
    });

    expect(proposal.isSafetyControl).toBe(true);
    expect(proposal.requiresRiskAcknowledgement).toBe(true);

    // Omitted, false, "true", 1, null -> ALL refused with 400 and nonce NOT consumed
    for (const badAck of [undefined, false, 'true', 1, null, {}]) {
      const denied = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-sysai', {
        acknowledgedRisks: badAck,
      });
      expect(denied).toEqual({
        ok: false,
        status: 400,
        error: 'Explicit risk acknowledgement (acknowledgedRisks: true) is required to confirm this draft',
      });
    }

    // Strict boolean true succeeds once, then replay is 409
    const confirmed = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-sysai', {
      acknowledgedRisks: true,
    });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.proposal.isSafetyControl).toBe(true);
      expect(confirmed.proposal.requiresRiskAcknowledgement).toBe(true);
    }

    const replay = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-sysai', {
      acknowledgedRisks: true,
    });
    expect(replay).toEqual({ ok: false, status: 409, error: DRAFT_REPLAY_ERROR });
  });

  it('keeps VALID_ACTIONS in exact sync with ASSISTANT_DRAFT_ACTIONS (including draft_benchmark_task)', () => {
    // Exhaustiveness pin: every AssistantDraftAction union member must appear in ASSISTANT_DRAFT_ACTIONS and VALID_ACTIONS.
    const exhaustive: Record<AssistantDraftAction, true> = {
      adopt: true,
      promote_baseline: true,
      edit_inputs: true,
      set_harness_models: true,
      edit_coding_agent_config: true,
      offer_system_ai_model: true,
      edit_prices: true,
      edit_eval_suite: true,
      draft_skill_version: true,
      draft_benchmark_task: true,
      draft_environment_image: true,
      stage_byo_study_config: true,
      add_model_service: true,
      rollback_part: true,
    };
    const expected = Object.keys(exhaustive).sort();
    expect([...ASSISTANT_DRAFT_ACTIONS].sort()).toEqual(expected);
    expect([...VALID_ACTIONS].sort()).toEqual(expected);
    expect(VALID_ACTIONS.has('draft_benchmark_task')).toBe(true);
  });

  it('reserves the larger signed payload for a verified compact import and keeps the ordinary UTF-8 limit', () => {
    const store = new DraftConfirmStore();
    const tasks = Array.from({ length: 25 }, (_, i) => ({
      staging_id: 'stg-' + String(i).padStart(24, '0'),
      task_repo: 'studio-forecast-study',
      task_slug: 'check-region-' + i,
      manifest_digest: sha256Hex('file-' + i),
      overwrite_task: false,
      proof_id: 'proof-' + 'f'.repeat(20) + '-' + String(i).padStart(32, '0'),
      suite_name: 'forecast',
      work_type: 'forecast',
    }));
    const batch = { mode: 'import_task', staging_user_hash: 'a'.repeat(16), tasks };
    const input: SignDraftProposalInput = {
      action: 'draft_benchmark_task',
      userId: 'alice@example.com',
      sessionId: 'quick-ui',
      changeId: 'chg-batch-' + 'a'.repeat(48),
      summary: 'Add the reviewed cases',
      touchesAccess: false,
      params: {
        mode: 'import_task',
        taskRepo: tasks[0].task_repo,
        taskSlug: tasks[0].task_slug,
        suiteName: 'forecast',
        batchTaskCount: tasks.length,
      },
      installedDigest: 'a'.repeat(64),
      baseRelease: 'b'.repeat(64),
      editsJson: JSON.stringify(batch),
      diffLines: tasks.map((task) => ({
        file: 'evals/harbor/tasks/' + task.task_repo + '/' + task.task_slug,
        path: 'Task files',
        op: 'add',
        oldValue: null,
        newValue: task.task_slug,
        accessImpact: false,
      })),
      kitYamlHasComments: false,
    };
    expect(Buffer.byteLength(input.editsJson!)).toBeGreaterThan(8192);
    const { proposalToken } = store.signDraftProposal(input);
    expect(store.verifyDraftProposal(proposalToken, 'other', input.sessionId)).toMatchObject({ status: 403 });
    const verified = store.verifyDraftProposal(proposalToken, input.userId, input.sessionId);
    expect(verified.ok && verified.proposal.editsJson).toBe(input.editsJson);
    expect(store.verifyDraftProposal(proposalToken, input.userId, input.sessionId)).toMatchObject({ status: 409 });

    const sign = (patch: Partial<SignDraftProposalInput>) => store.signDraftProposal({ ...input, ...patch });
    const ordinary = { action: 'edit_inputs' as const, displayAction: input.action };
    const atLimit = JSON.stringify('雪'.repeat(2730));
    expect(Buffer.byteLength(atLimit)).toBe(8192);
    expect(() => sign({ ...ordinary, editsJson: atLimit })).not.toThrow();
    expect(() => sign({ ...ordinary, editsJson: atLimit + ' ' })).toThrow(/8192/);
    expect(() => sign(ordinary)).toThrow(/8192/);
    expect(() => sign({ params: { ...input.params, batchTaskCount: 24 } })).toThrow();
    expect(() => sign({ params: { ...input.params, note: '雪'.repeat(200) } })).toThrow(/10000/);
    for (const editsJson of [
      '{bad',
      'x'.repeat(65537),
      input.editsJson!.replace('{', '{"mode":"import_task",'),
      JSON.stringify({ ...batch, tasks: [...tasks, tasks[0]] }),
      ...[
        { proof_id: undefined },
        { proof_id: tasks[1].proof_id },
        { manifest_digest: 'unverified' },
        { staging_id: tasks[1].staging_id },
        { overwrite_task: true },
        { task_slug: '../other' },
        { mode: 'remove_task' },
        { suite_name: 'unrelated' },
      ].map((patch) => JSON.stringify({ ...batch, tasks: [{ ...tasks[0], ...patch }, ...tasks.slice(1)] })),
    ]) {
      expect(() => sign({ editsJson })).toThrow();
    }
  });

  it('binds editsJson, installedDigest, baseRelease, diffLines, and kitYamlHasComments for draft_benchmark_task', () => {
    const store = new DraftConfirmStore();
    const baseRelease = 'a'.repeat(64);
    const installedDigest = 'b'.repeat(64);
    const editsJson = JSON.stringify({
      mode: 'remove_task',
      task_repo: 'custom',
      task_slug: 'sample-task',
      detach_from_suites: 'all',
    });
    const diffLines = [
      {
        file: 'evals/harbor/tasks/custom/sample-task',
        path: 'task directory + referencing suite entries',
        op: 'delete' as const,
        oldValue: 'tasks/custom/sample-task',
        newValue: null,
        accessImpact: false,
      },
    ];

    const proposal = store.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'quick-ui',
      action: 'draft_benchmark_task',
      displayAction: 'remove_benchmark_task',
      changeId: 'chg-rm-task-1',
      summary: 'Remove custom benchmark task custom/sample-task',
      touchesAccess: false,
      params: { changeId: 'chg-rm-task-1', mode: 'remove_task', taskRepo: 'custom', taskSlug: 'sample-task' },
      editsJson,
      installedDigest,
      baseRelease,
      diffLines,
      kitYamlHasComments: false,
    });

    const verified = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'quick-ui');
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.proposal.action).toBe('draft_benchmark_task');
      expect(verified.proposal.editsJson).toBe(editsJson);
      expect(verified.proposal.installedDigest).toBe(installedDigest);
      expect(verified.proposal.baseRelease).toBe(baseRelease);
      expect(verified.proposal.diffLines).toEqual(diffLines);
      expect(verified.proposal.kitYamlHasComments).toBe(false);
    }

    // Must enforce isInputEditAction + requiresInstalledDigest invariants (fail closed if missing)
    expect(() =>
      store.signDraftProposal({
        userId: 'alice@example.com',
        sessionId: 'quick-ui',
        action: 'draft_benchmark_task',
        changeId: 'chg-missing-edits',
        summary: 'Task draft',
        touchesAccess: false,
        params: {},
        installedDigest,
        baseRelease,
        diffLines,
        kitYamlHasComments: false,
      })
    ).toThrow(/editsJson is required/i);

    expect(() =>
      store.signDraftProposal({
        userId: 'alice@example.com',
        sessionId: 'quick-ui',
        action: 'draft_benchmark_task',
        changeId: 'chg-empty-digest',
        summary: 'Task draft',
        touchesAccess: false,
        params: {},
        editsJson,
        installedDigest: '',
        baseRelease,
        diffLines,
        kitYamlHasComments: false,
      })
    ).toThrow(/installedDigest SHA-256 is required/i);

    expect(() =>
      store.signDraftProposal({
        userId: 'alice@example.com',
        sessionId: 'quick-ui',
        action: 'draft_benchmark_task',
        changeId: 'chg-missing-base',
        summary: 'Task draft',
        touchesAccess: false,
        params: {},
        editsJson,
        installedDigest,
        diffLines,
        kitYamlHasComments: false,
      })
    ).toThrow(/baseRelease SHA-256 is required/i);

    expect(() =>
      store.signDraftProposal({
        userId: 'alice@example.com',
        sessionId: 'quick-ui',
        action: 'draft_benchmark_task',
        changeId: 'chg-empty-diff',
        summary: 'Task draft',
        touchesAccess: false,
        params: {},
        editsJson,
        installedDigest,
        baseRelease,
        diffLines: [],
        kitYamlHasComments: false,
      })
    ).toThrow(/non-empty diffLines are required/i);

    expect(() =>
      store.signDraftProposal({
        userId: 'alice@example.com',
        sessionId: 'quick-ui',
        action: 'draft_benchmark_task',
        changeId: 'chg-missing-comments-flag',
        summary: 'Task draft',
        touchesAccess: false,
        params: {},
        editsJson,
        installedDigest,
        baseRelease,
        diffLines,
      })
    ).toThrow(/kitYamlHasComments boolean is required/i);
  });

  it('P3-4: stage_byo_study_config binds verbatim overlayFiles SHA-256 manifest, studyId, bundleSlug, and enforces one-time nonce replay protection', () => {
    const store = new DraftConfirmStore();
    const content = 'print("hello")\n';
    const buf = Buffer.from(content, 'utf8');
    const sha256 = sha256Hex(buf);

    expect(() =>
      store.signDraftProposal({
        userId: 'alice@example.com',
        sessionId: 'sess-byo',
        action: 'stage_byo_study_config',
        changeId: 'byo-study-1-v1',
        summary: 'Stage BYO config',
        touchesAccess: false,
        params: { studyId: 'byo-study-1', bundleSlug: 'v1' },
        overlayFiles: [],
      })
    ).toThrow(/non-empty verbatim overlayFiles/i);

    // Tampered SHA-256 rejected at signing time
    expect(() =>
      store.signDraftProposal({
        userId: 'alice@example.com',
        sessionId: 'sess-byo',
        action: 'stage_byo_study_config',
        changeId: 'byo-study-1-v1',
        summary: 'Stage BYO config',
        touchesAccess: false,
        params: { studyId: 'byo-study-1', bundleSlug: 'v1' },
        overlayFiles: [{ path: 'config/driver.py', bytes: buf.byteLength, sha256: '0'.repeat(64), content }],
      })
    ).toThrow(/invalid overlayFiles/i);

    const proposal = store.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-byo',
      action: 'stage_byo_study_config',
      changeId: 'byo-study-1-v1',
      summary: 'Stage 1 governed BYO file',
      touchesAccess: false,
      params: { studyId: 'byo-study-1', bundleSlug: 'v1' },
      overlayFiles: [{ path: 'config/driver.py', bytes: buf.byteLength, sha256, content }],
    });
    expect(proposal.overlayFiles).toHaveLength(1);
    expect(proposal.overlayFiles?.[0].sha256).toBe(sha256);

    const verified = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-byo');
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.proposal.action).toBe('stage_byo_study_config');
      expect(verified.proposal.overlayFiles?.[0].sha256).toBe(sha256);
    }

    const replay = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-byo');
    expect(replay).toEqual({ ok: false, status: 409, error: DRAFT_REPLAY_ERROR });
  });
});
