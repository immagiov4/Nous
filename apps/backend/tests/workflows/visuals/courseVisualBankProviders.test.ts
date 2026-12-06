import { expect, test, vi } from 'vitest';
import { generateStructuredOutput } from '../../../src/services/providers/structuredGeneration.js';
import { courseVisualBankProviders } from '../../../src/workflows/visuals/courseVisualBank/providers.js';

vi.mock('../../../src/services/providers/structuredGeneration.js', () => ({
  generateStructuredOutput: vi.fn(),
}));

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
});
