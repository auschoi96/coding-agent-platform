import { describe, expect, it } from 'vitest';
import {
  buildWorkTypeOptions,
  findUnselectedProvenIds,
  formatDraftTargetSuiteHeading,
  isBatchPlacementReady,
  type DisplayedStagedTaskEntry,
} from '@/lib/staged-tasks';

function makeDisplayed(
  stagingId: string,
  passingProofId: string | null,
  canSelectForBatch = passingProofId !== null
): DisplayedStagedTaskEntry {
  return {
    entry: {
      staged: {
        stagingId,
        suggestedRepo: 'custom',
        suggestedSlug: `task-${stagingId}`,
        taskName: `custom/task-${stagingId}`,
        taskChecksum: 'a'.repeat(64),
        files: [],
        totalBytes: 100,
        hasMetricsJson: false,
        usesFromSessionTemplate: false,
        stagedAt: '2026-12-09T10:00:00Z',
        expiresAt: '',
      },
      taskRepo: 'custom',
      taskSlug: `task-${stagingId}`,
    },
    passingProofId,
    passingProofStartedAt: passingProofId ? 1700000000000 : null,
    canSelectForBatch,
    hiddenDuplicateCount: 0,
  };
}

describe('staged-tasks batch UX helpers', () => {
  it('isBatchPlacementReady refuses batch preview until placement is explicitly chosen and named', () => {
    expect(
      isBatchPlacementReady({
        placementChosen: false,
        destinationMode: 'general',
        generalSuiteName: 'own-work',
        targetedSuiteName: '',
      })
    ).toBe(false);

    expect(
      isBatchPlacementReady({
        placementChosen: true,
        destinationMode: 'general',
        generalSuiteName: '   ',
        targetedSuiteName: '',
      })
    ).toBe(false);

    expect(
      isBatchPlacementReady({
        placementChosen: true,
        destinationMode: 'general',
        generalSuiteName: 'own-work',
        targetedSuiteName: '',
      })
    ).toBe(true);

    expect(
      isBatchPlacementReady({
        placementChosen: true,
        destinationMode: 'targeted',
        generalSuiteName: 'own-work',
        targetedSuiteName: '   ',
      })
    ).toBe(false);

    expect(
      isBatchPlacementReady({
        placementChosen: true,
        destinationMode: 'targeted',
        generalSuiteName: 'own-work',
        targetedSuiteName: 'sql-checks',
      })
    ).toBe(true);

    expect(
      isBatchPlacementReady({
        placementChosen: true,
        destinationMode: 'standalone',
        generalSuiteName: '',
        targetedSuiteName: '',
      })
    ).toBe(true);
  });

  it('findUnselectedProvenIds detects newly proven rows absent from selectedBatchIds', () => {
    const displayed = [
      makeDisplayed('stg-1', 'proof-1'),
      makeDisplayed('stg-2', 'proof-2'),
      makeDisplayed('stg-3', 'proof-manual-3'),
      makeDisplayed('stg-4', null, false),
    ];
    expect(findUnselectedProvenIds(displayed, ['stg-1', 'stg-2'])).toEqual(['stg-3']);
    expect(findUnselectedProvenIds(displayed, ['stg-1', 'stg-2', 'stg-3'])).toEqual([]);
  });

  it('formatDraftTargetSuiteHeading states "into suite X" clearly for single and batch adopts', () => {
    expect(
      formatDraftTargetSuiteHeading({
        destinationMode: 'targeted',
        suiteName: 'sql-tool-checks',
        taskCount: 10,
      })
    ).toBe('Adopting 10 tasks into suite sql-tool-checks');

    expect(
      formatDraftTargetSuiteHeading({
        destinationMode: 'general',
        suiteName: 'own-work',
        taskCount: 1,
      })
    ).toBe('Adopting 1 task into suite own-work');

    expect(
      formatDraftTargetSuiteHeading({
        destinationMode: 'standalone',
        suiteName: null,
        taskCount: 3,
      })
    ).toBe('Adopting 3 tasks as standalone (no suite)');
  });

  it('buildWorkTypeOptions includes profile work_types without invented presets', () => {
    expect(
      buildWorkTypeOptions({
        sharedWorkType: 'general',
        suiteWorkTypes: ['sql', 'ops', 'feature'],
      })
    ).toEqual(['general', 'sql', 'ops', 'feature']);
  });
});
