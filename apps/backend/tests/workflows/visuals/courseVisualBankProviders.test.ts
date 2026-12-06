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
  vi.mocked(generateStructuredOutput).mockResolvedValueOnce({ decision });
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
