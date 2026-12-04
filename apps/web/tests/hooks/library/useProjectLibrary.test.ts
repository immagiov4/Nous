import assert from 'node:assert/strict';
import { expect, test, vi } from 'vitest';
import {
  acknowledgeSectionPatch,
  buildAutosaveSignature,
  buildPersistenceSignature,
  sameAutosaveSignature,
} from '../../../services/projects/repository/persistenceSignature.ts';
import { createEmptyWorkspaceDomainState } from '../../../services/workspace/domain.ts';
import type { WorkspaceDomainState } from '../../../types.ts';
import { updateLessons } from '../../../utils/learning/pathNodes.ts';
import { buildTestLearningPlan, buildTestLesson } from '../../helpers/learningPlan.ts';

test('buildPersistenceSignature only depends on persisted workspace domain state', () => {
  const state = createEmptyWorkspaceDomainState();
  const signatureA = buildPersistenceSignature(state);
  const signatureB = buildPersistenceSignature({
    ...state,
    learningPlan: buildTestLearningPlan([], { backgroundMusicUrl: '' }),
  });

  assert.notEqual(signatureA, signatureB);
  assert.equal(signatureA, buildPersistenceSignature(createEmptyWorkspaceDomainState()));
});

test('acknowledging one section does not decode or encode an unrelated lesson', () => {
  const unrelatedContent = 'This is an unrelated lesson.'.repeat(100);
  const state = {
    ...createEmptyWorkspaceDomainState(),
    learningPlan: buildTestLearningPlan([
      buildTestLesson({ id: 'first' }),
      buildTestLesson({ id: 'second', content: unrelatedContent }),
    ]),
  };
  const baseline = buildAutosaveSignature(state);
  const parse = vi.spyOn(JSON, 'parse');
  const stringify = vi.spyOn(JSON, 'stringify');
  try {
    acknowledgeSectionPatch(baseline, { sectionId: 'first', annotations: [] });
    const parsedUnrelatedLesson = parse.mock.calls.some(([json]) =>
      json.includes(unrelatedContent)
    );
    const serializedUnrelatedLesson = stringify.mock.results.some(
      result => typeof result.value === 'string' && result.value.includes(unrelatedContent)
    );
    expect({ parsedUnrelatedLesson, serializedUnrelatedLesson }).toEqual({
      parsedUnrelatedLesson: false,
      serializedUnrelatedLesson: false,
    });
  } finally {
    parse.mockRestore();
    stringify.mockRestore();
  }
});

test('buildPersistenceSignature detects persisted changes in large referenced state', () => {
  const state: WorkspaceDomainState = {
    ...createEmptyWorkspaceDomainState(),
    documentAssets: {
      kind: 'pdf',
      parsedAt: '2026-04-28T00:00:00.000Z',
      imageCount: 1,
      sourceHash: 'source-hash',
      usedImages: [
        {
          id: 'image-1',
          mimeType: 'image/png',
          dataUrl: `data:image/png;base64,${'a'.repeat(1024)}`,
          textBefore: 'before',
          textAfter: 'after',
          sourceOrder: 1,
          pageNumber: 2,
        },
      ],
    },
    learningPlan: buildTestLearningPlan(
      [
        buildTestLesson({
          id: 'section-1',
          title: 'Lezione',
          description: 'Descrizione',
          content: 'Contenuto',
        }),
      ],
      { summary: 'Sintesi' }
    ),
  };

  const unchangedClone = { ...state };
  const changedClone: WorkspaceDomainState = {
    ...state,
    learningPlan: state.learningPlan
      ? {
          ...state.learningPlan,
          modules: updateLessons(state.learningPlan.modules, section =>
            section.id === 'section-1' ? { ...section, content: 'Contenuto aggiornato' } : section
          ),
        }
      : null,
  };

  assert.equal(buildPersistenceSignature(state), buildPersistenceSignature(unchangedClone));
  assert.notEqual(buildPersistenceSignature(state), buildPersistenceSignature(changedClone));
});

test('internal signatures ignore object key order and omitted optional fields while preserving source identity and array order', () => {
  const first = buildTestLesson({
    id: 'first',
    annotations: undefined,
    quizState: { answers: [0], isSubmitted: false },
  });
  const second = buildTestLesson({ id: 'second' });
  const state: WorkspaceDomainState = {
    ...createEmptyWorkspaceDomainState(),
    source: {
      kind: 'pdf',
      file: { name: 'synthetic.pdf', mimeType: 'application/pdf', data: 'c3ludGhldGlj' },
    },
    learningPlan: buildTestLearningPlan([first, second]),
  };
  const persistedPayload = JSON.stringify(state);
  const clone: WorkspaceDomainState = JSON.parse(persistedPayload);
  clone.source = state.source;
  clone.learningPlan = Object.fromEntries(
    Object.entries(clone.learningPlan ?? {}).reverse()
  ) as WorkspaceDomainState['learningPlan'];
  assert.ok(sameAutosaveSignature(buildAutosaveSignature(state), buildAutosaveSignature(clone)));
  assert.equal(buildPersistenceSignature(state), buildPersistenceSignature(clone));
  assert.ok(state.source);
  assert.ok(
    !sameAutosaveSignature(
      buildAutosaveSignature(state),
      buildAutosaveSignature({ ...state, source: { ...state.source } })
    )
  );
  const reversed = { ...state, learningPlan: buildTestLearningPlan([second, first]) };
  assert.ok(
    !sameAutosaveSignature(buildAutosaveSignature(state), buildAutosaveSignature(reversed))
  );
  const reorderedAnswers = {
    ...state,
    learningPlan: buildTestLearningPlan([
      { ...first, quizState: { answers: [1, 0], isSubmitted: false } },
      second,
    ]),
  };
  const originalAnswers = {
    ...state,
    learningPlan: buildTestLearningPlan([
      { ...first, quizState: { answers: [0, 1], isSubmitted: false } },
      second,
    ]),
  };
  assert.ok(
    !sameAutosaveSignature(
      buildAutosaveSignature(reorderedAnswers),
      buildAutosaveSignature(originalAnswers)
    )
  );
  assert.ok(state.learningPlan);
  const baseline = buildAutosaveSignature(state);
  const patch = { sectionId: 'first', annotations: [] };
  const expected = buildAutosaveSignature({
    ...state,
    learningPlan: {
      ...state.learningPlan,
      modules: updateLessons(state.learningPlan.modules, lesson =>
        lesson.id === 'first' ? { ...lesson, annotations: [] } : lesson
      ),
    },
  });
  assert.ok(sameAutosaveSignature(expected, baseline, patch));
  assert.ok(!sameAutosaveSignature(expected, baseline));
  acknowledgeSectionPatch(baseline, patch);
  assert.ok(sameAutosaveSignature(expected, baseline));
  assert.ok(!sameAutosaveSignature(buildAutosaveSignature(state), baseline));
  const otherDirtyEdit = buildAutosaveSignature({
    ...state,
    learningPlan: {
      ...state.learningPlan,
      modules: updateLessons(state.learningPlan.modules, lesson =>
        lesson.id === 'first'
          ? { ...lesson, annotations: [] }
          : { ...lesson, content: 'Unsaved change to the other lesson' }
      ),
    },
  });
  assert.ok(!sameAutosaveSignature(otherDirtyEdit, baseline));
  assert.equal(JSON.stringify(state), persistedPayload);
  assert.equal(Object.hasOwn(first, 'annotations'), true);
});
