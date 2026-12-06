import { expect, test, vi } from 'vitest';
import { generateStructuredOutput } from '../../../src/services/providers/structuredGeneration.js';
import { courseVisualBankProviders } from '../../../src/workflows/visuals/courseVisualBank/providers.js';

vi.mock('../../../src/services/providers/structuredGeneration.js', () => ({
  generateStructuredOutput: vi.fn(),
}));

test('routes close-up anatomy to Commons or a schematic in the planner request', async () => {
  vi.mocked(generateStructuredOutput).mockResolvedValueOnce({ briefs: [] });
  await courseVisualBankProviders.plan(
    {
      courseId: 'course',
      planRevision: 1,
      projectId: 'project',
      targetLanguage: 'it',
      userId: 'user',
      lessons: [],
    },
    new AbortController().signal,
    'openrouter'
  );
  const request = vi.mocked(generateStructuredOutput).mock.lastCall?.[0];
  expect(request?.system).toContain(
    'choose commons for documented photographs or anatomical diagrams'
  );
  expect(request?.system).toContain('Choose simple_diagram when a schematic can teach the point');
  expect(request?.system).toMatch(
    /Keep close-ups where accurate anatomy is essential[^.]+out of the generated route/u
  );
});

test.each([
  'it',
  'Italiano',
  'Italian',
])('sends Luna an unambiguous target language for %s', async targetLanguage => {
  const decision = {
    verdict: 'keep',
    suggestedMedium: 'generated',
    reason: 'Correct Italian labels',
    reasonCode: 'approved',
    bleedDetected: false,
  };
  vi.mocked(generateStructuredOutput).mockResolvedValueOnce({
    visibleAnatomy: 'The femur and tibia meet at a single hinge joint.',
    decision,
  });
  await expect(
    courseVisualBankProviders.review({
      crop: { bytes: new Uint8Array([0]), mediaType: 'image/png' },
      brief: { subjectEn: 'Knee implant', promptEn: 'Label the femoral and tibial components' },
      panelIndex: 0,
      targetLanguage,
      signal: new AbortController().signal,
      provider: 'openrouter',
    })
  ).resolves.toEqual(decision);
  const request = vi.mocked(generateStructuredOutput).mock.lastCall?.[0];
  expect(JSON.parse(request?.prompt ?? '{}')).toMatchObject({
    targetLanguage: 'Italian (it)',
    subjectEn: 'Knee implant',
    promptEn: 'Label the femoral and tibial components',
  });
});

test('requires the visual anatomy observation alongside Luna’s verdict', async () => {
  const decision = {
    verdict: 'drop',
    suggestedMedium: 'simple_diagram',
    reason: 'One thumb and five fingers are visible.',
    reasonCode: 'accuracy',
    bleedDetected: false,
  };
  const review = () =>
    courseVisualBankProviders.review({
      crop: { bytes: new Uint8Array([0]), mediaType: 'image/png' },
      brief: { subjectEn: 'Palmar grasp', promptEn: 'Show a child grasping a ring' },
      panelIndex: 0,
      targetLanguage: 'English',
      signal: new AbortController().signal,
      provider: 'openrouter',
    });

  vi.mocked(generateStructuredOutput).mockResolvedValueOnce({ decision });
  await expect(review()).rejects.toMatchObject({ name: 'ZodError' });

  vi.mocked(generateStructuredOutput).mockResolvedValueOnce({
    visibleAnatomy: 'There are five curled fingers and one opposed thumb.',
    decision,
  });
  await expect(review()).resolves.toEqual(decision);
  const request = vi.mocked(generateStructuredOutput).mock.lastCall?.[0];
  expect(request?.system).toContain('four fingers and one thumb');
  expect(request?.system).toMatch(
    /extra, missing, fused, or deformed digit[^.]+requires verdict drop/u
  );
  expect(request?.system).toContain(
    'Drop photorealistic close-ups that rely on the exact form or position of fingers, hands, or other anatomy'
  );
});
