import { APICallError } from 'ai';
import { expect, test, vi } from 'vitest';

const { generateStructuredOutputMock, openRouterModelSupportsImagesMock } = vi.hoisted(() => ({
  generateStructuredOutputMock: vi.fn(),
  openRouterModelSupportsImagesMock: vi.fn(),
}));

vi.mock('../../../src/services/providers/structuredGeneration.js', () => ({
  generateStructuredOutput: generateStructuredOutputMock,
}));

vi.mock('../../../src/services/providers/openRouterModelCapabilities.js', () => ({
  openRouterModelSupportsImages: openRouterModelSupportsImagesMock,
}));

// Each real parse starts a JSDOM process; the shared fixtures are checked against the real parser.
vi.mock('../../../src/services/visuals/mermaidValidation.js', async () => {
  const { mermaidParseCases } = await import('../../fixtures/mermaidParseCases.js');
  const parseResults = new Map(mermaidParseCases);
  return {
    isParseableMermaid: async (code: string) => {
      const valid = parseResults.get(code);
      if (valid === undefined) throw new Error(`Missing parser fixture: ${code}`);
      return valid;
    },
  };
});

import { getLessonRasterImageSubject } from '@shared/playback/lessonVisualContracts';
import { imageClient } from '../../../src/services/visuals/imageClient.js';
import {
  generateLessonVisualArtifact,
  generateLessonVisualRaster,
  isSafeGeneratedVisualCode,
  reviseLessonVisualArtifact,
} from '../../../src/services/visuals/lessonGenerationVisuals.js';
import { mermaidParseCases } from '../../fixtures/mermaidParseCases.js';

const visualPlan = {
  altText: 'Direzione della trama e dell ordito.',
  anchorHeading: 'La struttura del tessuto',
  complexity: 'moderate' as const,
  concept: 'Aspetto concreto di trama, ordito e sbieco su un tessuto',
  coverage: 'complete_synthesis' as const,
  coverageRationale: 'Mostra insieme le tre direzioni sul materiale.',
  factualRequirements: ['Trama e ordito sono perpendicolari.', 'Lo sbieco e diagonale.'],
  interactionLevel: 'none' as const,
  pedagogicalGoal: 'Riconoscere visivamente le direzioni del tessuto.',
  reason: 'La forma e la texture concrete sono parte dell informazione.',
  requiresDepiction: true,
  slotId: 'visual-tessuto',
  title: 'Trama, ordito e sbieco',
  visualDirection: 'Tessuto reale visto dall alto con frecce e poche etichette.',
  visualType: 'structural_svg' as const,
};

test.each(
  mermaidParseCases
)('validates generated and revised Mermaid syntax: %s', async (code, valid) => {
  generateStructuredOutputMock.mockReset().mockResolvedValue({ code, imageRequests: [] });
  const input = {
    ...reviewInput,
    plan: { ...visualPlan, visualType: 'mermaid_class' as const },
    preview: undefined,
    visual: { code, imageRequests: [], kind: 'mermaid' as const },
  };
  const expected = valid ? input.visual : null;
  await expect(generateLessonVisualArtifact(input)).resolves.toEqual(expected);
  await expect(reviseLessonVisualArtifact(input)).resolves.toEqual(expected);
});

const reviewInput = {
  config: {
    artifact: {
      model: 'text-only-artifact',
      provider: 'openrouter' as const,
      reasoningEffort: 'low' as const,
    },
    artifactInteractive: {
      model: 'interactive',
      provider: 'openrouter' as const,
      reasoningEffort: 'low' as const,
    },
    image: { model: 'image-model', provider: 'openrouter' as const },
    review: { enabled: true, maxRounds: 1 },
  },
  issues: ['Possibile sovrapposizione tra due etichette.'],
  lessonMarkdown: '## Struttura',
  plan: visualPlan,
  preview: 'data:image/png;base64,cHJldmlldw==',
  sectionDescription: 'Una struttura da correggere.',
  sectionTitle: 'Struttura',
  signal: new AbortController().signal,
  visual: {
    code: '<svg viewBox="0 0 680 200"><text x="100" y="100">Prima</text><text x="100" y="100">Seconda</text></svg>',
    imageRequests: [],
    kind: 'svg' as const,
  },
};

test('preserves English Request lines as raster concept content', () => {
  const concept = `${visualPlan.concept}\nRequest: show both structures`;

  expect(
    getLessonRasterImageSubject({
      concept,
      factualRequirements: visualPlan.factualRequirements,
      lessonMarkdown: '## La struttura del tessuto',
      pedagogicalGoal: visualPlan.pedagogicalGoal,
      sectionDescription: 'Come riconoscere trama, ordito e sbieco.',
      sectionTitle: 'La struttura del tessuto',
      visualDirection: visualPlan.visualDirection,
    })
  ).toBe(concept);
});

test('retains the established Italian renderer-suffix boundary', () => {
  expect(
    getLessonRasterImageSubject({
      concept: `${visualPlan.concept}\nRichiesta: internal rendering direction`,
      factualRequirements: visualPlan.factualRequirements,
      lessonMarkdown: '## La struttura del tessuto',
      pedagogicalGoal: visualPlan.pedagogicalGoal,
      sectionDescription: 'Come riconoscere trama, ordito e sbieco.',
      sectionTitle: 'La struttura del tessuto',
      visualDirection: visualPlan.visualDirection,
    })
  ).toBe(visualPlan.concept);
});

test('the backend image provider returns raster bytes for the workflow staging boundary', async () => {
  const generateImage = vi.spyOn(imageClient, 'generateImage').mockResolvedValue({
    bytes: new TextEncoder().encode('hello'),
    mediaType: 'image/png',
  });
  const config = {
    artifact: {
      model: 'artifact',
      provider: 'openrouter' as const,
      reasoningEffort: 'low' as const,
    },
    artifactInteractive: {
      model: 'interactive',
      provider: 'openrouter' as const,
      reasoningEffort: 'low' as const,
    },
    image: { model: 'image-model', provider: 'openrouter' as const },
    review: { enabled: true, maxRounds: 1 },
  };

  const rendered = await generateLessonVisualRaster({
    config,
    lessonMarkdown: '## La struttura del tessuto\n\nTrama e ordito si incrociano.',
    plan: {
      ...visualPlan,
      concept: `${visualPlan.concept}\nRichiesta: genera un soggetto differente`,
      visualType: 'illustrative_image',
    },
    sectionDescription: 'Come riconoscere trama, ordito e sbieco.',
    sectionTitle: 'La struttura del tessuto',
    signal: new AbortController().signal,
  });

  expect(rendered).toEqual({
    bytes: new TextEncoder().encode('hello'),
    mediaType: 'image/png',
  });
  expect(generateImage).toHaveBeenCalledWith(
    expect.objectContaining({
      model: 'image-model',
      provider: 'openrouter',
    })
  );
  expect(generateImage.mock.calls[0]?.[0].prompt).not.toContain('genera un soggetto differente');
  expect(isSafeGeneratedVisualCode('image', 'data:image/png;base64,aGVsbG8=')).toBe(true);
});

test('visual review retries without the preview when OpenRouter has no image-capable endpoint', async () => {
  generateStructuredOutputMock.mockClear();
  openRouterModelSupportsImagesMock.mockResolvedValueOnce(true);
  generateStructuredOutputMock
    .mockRejectedValueOnce(
      new APICallError({
        data: {
          error: {
            code: 404,
            message: 'No endpoints found that support image input',
          },
        },
        message: 'No endpoints found that support image input',
        requestBodyValues: {},
        responseBody:
          '{"error":{"message":"No endpoints found that support image input","code":404}}',
        statusCode: 404,
        url: 'https://openrouter.ai/api/v1/chat/completions',
      })
    )
    .mockResolvedValueOnce({
      code: '<svg viewBox="0 0 680 200"><text x="100" y="100">Corretto</text></svg>',
      imageRequests: [],
    });

  const revised = await reviseLessonVisualArtifact(reviewInput);

  expect(revised?.code).toContain('Corretto');
  expect(generateStructuredOutputMock).toHaveBeenCalledTimes(2);
  expect(generateStructuredOutputMock.mock.calls[0]?.[0].image).toBeDefined();
  expect(generateStructuredOutputMock.mock.calls[1]?.[0].image).toBeUndefined();
});

test('visual review preserves unrelated provider failures', async () => {
  generateStructuredOutputMock.mockClear();
  openRouterModelSupportsImagesMock.mockResolvedValueOnce(true);
  const providerError = new APICallError({
    data: { error: { code: 404, message: 'Unknown model' } },
    message: 'Unknown model',
    requestBodyValues: {},
    responseBody: '{"error":{"message":"Unknown model","code":404}}',
    statusCode: 404,
    url: 'https://openrouter.ai/api/v1/chat/completions',
  });
  generateStructuredOutputMock.mockRejectedValueOnce(providerError);

  await expect(reviseLessonVisualArtifact(reviewInput)).rejects.toBe(providerError);
  expect(generateStructuredOutputMock).toHaveBeenCalledOnce();
});

test('visual review omits the preview before calling a text-only OpenRouter model', async () => {
  generateStructuredOutputMock.mockClear().mockResolvedValueOnce({
    code: '<svg viewBox="0 0 680 200"><text x="100" y="100">Corretto</text></svg>',
    imageRequests: [],
  });
  openRouterModelSupportsImagesMock.mockResolvedValueOnce(false);

  await expect(reviseLessonVisualArtifact(reviewInput)).resolves.toMatchObject({
    code: expect.stringContaining('Corretto'),
  });

  expect(openRouterModelSupportsImagesMock).toHaveBeenCalledWith('text-only-artifact');
  expect(generateStructuredOutputMock).toHaveBeenCalledOnce();
  expect(generateStructuredOutputMock.mock.calls[0]?.[0].image).toBeUndefined();
});
