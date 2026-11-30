// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const feedbackId = 'cc49c9bd-c90e-449a-b12d-7117d7f16d49';
const submitFeedbackMock = vi.hoisted(() => vi.fn());
const fetchWithSupabaseAuthMock = vi.hoisted(() => vi.fn());
const captureFeedbackScreenshotMock = vi.hoisted(() => vi.fn());
const getFeedbackDiagnosticsSnapshotMock = vi.hoisted(() => vi.fn());

vi.mock('../../../services/feedback/feedbackApi.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../services/feedback/feedbackApi.ts')>()),
  submitFeedback: submitFeedbackMock,
}));
vi.mock('../../../services/auth/supabaseAuth.ts', () => ({
  fetchWithSupabaseAuth: fetchWithSupabaseAuthMock,
}));
vi.mock('../../../services/openrouter/transport/config.ts', () => ({
  getBackendUrl: () => 'https://api.nous.test',
}));
vi.mock('../../../services/feedback/captureScreenshot.ts', () => ({
  captureFeedbackScreenshot: captureFeedbackScreenshotMock,
}));
vi.mock('../../../services/feedback/browserDiagnostics.ts', () => ({
  getFeedbackDiagnosticsSnapshot: getFeedbackDiagnosticsSnapshotMock,
}));
vi.mock('../../../components/shared/SpeechInputButton.tsx', () => ({
  appendSpeechTranscription: (current: string, transcription: string) =>
    current ? `${current} ${transcription}` : transcription,
  default: ({ onTranscription }: { onTranscription: (text: string) => void }) => (
    <button type="button" onClick={() => onTranscription('Testo dettato dalla voce.')}>
      Voce
    </button>
  ),
}));

const { default: FeedbackDialog } = await import('../../../components/feedback/FeedbackDialog.tsx');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('FeedbackDialog', () => {
  beforeEach(() => {
    vi.spyOn(globalThis.navigator, 'languages', 'get').mockReturnValue(['it']);
    submitFeedbackMock.mockReset();
    captureFeedbackScreenshotMock.mockReset();
    getFeedbackDiagnosticsSnapshotMock.mockReset();
    getFeedbackDiagnosticsSnapshotMock.mockReturnValue({
      consoleEntries: [
        { level: 'error', message: '[Nous] errore recente', timestamp: '2026-07-16T10:00:00Z' },
      ],
      correlationIds: ['123e4567-e89b-42d3-a456-426614174000'],
      pageUrl: 'https://nous.test/library',
      productContext: {
        breadcrumbs: [
          {
            operation: 'opened-section',
            projectId: 'project-12345678',
            sectionId: 'section-12345678',
            surface: 'reader',
            timestamp: '2026-07-16T10:00:00Z',
          },
        ],
        project: { id: 'project-12345678', revision: 4 },
        section: { id: 'section-12345678' },
        surface: 'reader',
        workflow: {
          operation: 'load-section',
          runId: '123e4567-e89b-42d3-a456-426614174000',
          status: 'failed',
        },
      },
    });
  });

  test('reuses voice input and sends diagnostics only after explicit consent', async () => {
    const user = userEvent.setup();
    submitFeedbackMock.mockResolvedValue({ id: feedbackId, status: 'submitted' });
    render(<FeedbackDialog onClose={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Voce' }));
    await user.click(screen.getByRole('checkbox', { name: /Allega diagnostica tecnica/ }));
    await user.click(screen.getByRole('button', { name: 'Invia segnalazione' }));

    await waitFor(() =>
      expect(submitFeedbackMock).toHaveBeenCalledWith({
        category: 'bug',
        description: 'Testo dettato dalla voce.',
        diagnostics: {
          consoleEntries: [
            {
              level: 'error',
              message: '[Nous] errore recente',
              timestamp: '2026-07-16T10:00:00Z',
            },
          ],
          correlationIds: ['123e4567-e89b-42d3-a456-426614174000'],
          pageUrl: 'https://nous.test/library',
          productContext: {
            breadcrumbs: [
              {
                operation: 'opened-section',
                projectId: 'project-12345678',
                sectionId: 'section-12345678',
                surface: 'reader',
                timestamp: '2026-07-16T10:00:00Z',
              },
            ],
            project: { id: 'project-12345678', revision: 4 },
            section: { id: 'section-12345678' },
            surface: 'reader',
            workflow: {
              operation: 'load-section',
              runId: '123e4567-e89b-42d3-a456-426614174000',
              status: 'failed',
            },
          },
        },
        screenshot: undefined,
      })
    );
    expect(await screen.findByText('Segnalazione inviata')).toBeInTheDocument();
    expect(screen.getByText(`Riferimento: ${feedbackId}`)).toBeInTheDocument();
  });

  test('sends a consented product-context snapshot with a suggestion', async () => {
    const user = userEvent.setup();
    submitFeedbackMock.mockResolvedValue({ id: feedbackId, status: 'pending' });
    render(<FeedbackDialog onClose={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Suggerimento' }));
    expect(
      screen.getByRole('checkbox', { name: /Allega diagnostica tecnica/ })
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Aggiungi uno screenshot' })).toBeNull();
    expect(screen.getByText('Contesto prodotto')).toBeInTheDocument();
    expect(
      screen.getByText(/Codici assistenza.*123e4567-e89b-42d3-a456-426614174000/)
    ).toBeInTheDocument();
    expect(screen.getAllByText(/project-12345678/)).toHaveLength(2);
    expect(screen.getAllByText(/123e4567-e89b-42d3-a456-426614174000/)).toHaveLength(2);
    expect(screen.getAllByText(/Lettore/)).toHaveLength(2);
    expect(screen.getByText(/Caricamento lezione/)).toBeInTheDocument();
    expect(screen.queryByText(/load-section/)).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: /Allega diagnostica tecnica/ }));
    await user.type(
      screen.getByRole('textbox', { name: 'Descrizione' }),
      'Vorrei una scorciatoia per la libreria.'
    );
    await user.click(screen.getByRole('button', { name: 'Invia segnalazione' }));

    await waitFor(() =>
      expect(submitFeedbackMock).toHaveBeenCalledWith({
        category: 'enhancement',
        description: 'Vorrei una scorciatoia per la libreria.',
        diagnostics: expect.objectContaining({
          productContext: expect.objectContaining({
            project: expect.objectContaining({ id: 'project-12345678', revision: 4 }),
            section: expect.objectContaining({ id: 'section-12345678' }),
            surface: 'reader',
          }),
        }),
        screenshot: undefined,
      })
    );
  });

  test('submits the exact diagnostics snapshot shown after consent', async () => {
    const user = userEvent.setup();
    const initialSnapshot = {
      consoleEntries: [],
      pageUrl: 'https://nous.test/initial',
    };
    const consentedSnapshot = {
      consoleEntries: [],
      pageUrl: 'https://nous.test/consented',
      productContext: { surface: 'library' as const },
    };
    getFeedbackDiagnosticsSnapshotMock
      .mockReset()
      .mockReturnValueOnce(initialSnapshot)
      .mockReturnValueOnce(consentedSnapshot)
      .mockReturnValue({
        consoleEntries: [{ level: 'error', message: 'later', timestamp: 'later' }],
        pageUrl: 'https://nous.test/later',
      });
    submitFeedbackMock.mockResolvedValue({ id: feedbackId, status: 'pending' });
    render(<FeedbackDialog onClose={vi.fn()} />);

    await user.click(screen.getByRole('checkbox', { name: /Allega diagnostica tecnica/ }));
    expect(screen.getByText('https://nous.test/consented')).toBeInTheDocument();
    await user.type(
      screen.getByRole('textbox', { name: 'Descrizione' }),
      'Controllo lo snapshot consentito.'
    );
    await user.click(screen.getByRole('button', { name: 'Invia segnalazione' }));

    await waitFor(() =>
      expect(submitFeedbackMock).toHaveBeenCalledWith(
        expect.objectContaining({ diagnostics: consentedSnapshot })
      )
    );
    expect(getFeedbackDiagnosticsSnapshotMock).toHaveBeenCalledTimes(2);
  });

  test('logs only bounded diagnostics when feedback submission fails', async () => {
    const user = userEvent.setup();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const description = 'Synthetic private feedback text.';
    const screenshot = { dataUrl: 'data:image/png;base64,c2NyZWVuc2hvdA==' };
    const privateValues = [
      description,
      screenshot.dataUrl,
      'synthetic-raw-response-body',
      'synthetic-access-token',
      'https://private.nous.test/current-page',
    ];
    const { submitFeedback } = await vi.importActual<
      typeof import('../../../services/feedback/feedbackApi.ts')
    >('../../../services/feedback/feedbackApi.ts');
    const { getFeedbackDiagnosticsSnapshot, initializeFeedbackDiagnostics } = await vi.importActual<
      typeof import('../../../services/feedback/browserDiagnostics.ts')
    >('../../../services/feedback/browserDiagnostics.ts');
    submitFeedbackMock.mockImplementationOnce(submitFeedback);
    fetchWithSupabaseAuthMock.mockResolvedValueOnce(
      new Response(privateValues.join(' '), { status: 503 })
    );
    captureFeedbackScreenshotMock.mockResolvedValue(screenshot);
    render(<FeedbackDialog onClose={vi.fn()} />);

    await user.type(screen.getByRole('textbox', { name: 'Descrizione' }), description);
    await user.click(screen.getByRole('button', { name: 'Aggiungi uno screenshot' }));
    await screen.findByRole('img', { name: 'Anteprima screenshot allegato' });
    const consoleBeforeCapture = {
      debug: console.debug,
      info: console.info,
      warn: console.warn,
      error: console.error,
    };
    const stopDiagnostics = initializeFeedbackDiagnostics();
    try {
      const entriesBeforeSubmit = getFeedbackDiagnosticsSnapshot().consoleEntries;
      await user.click(screen.getByRole('button', { name: 'Invia segnalazione' }));
      await screen.findByRole('alert');
      expect(getFeedbackDiagnosticsSnapshot().consoleEntries).toEqual(entriesBeforeSubmit);
    } finally {
      stopDiagnostics();
      Object.assign(console, consoleBeforeCapture);
    }

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Invio non riuscito. Controlla la connessione e riprova.');
    expect(submitFeedbackMock).toHaveBeenCalledWith(
      expect.objectContaining({ description, screenshot })
    );
    expect(warning.mock.calls).toEqual([
      [
        '[Nous Feedback] Submission failed.',
        {
          category: 'http',
          httpStatus: 503,
          errorType: 'FeedbackSubmissionError',
        },
      ],
    ]);
    for (const privateValue of privateValues) {
      expect(alert).not.toHaveTextContent(privateValue);
      expect(JSON.stringify(warning.mock.calls)).not.toContain(privateValue);
    }
  });

  test('logs a fixed diagnostic for an unexpected submission error', async () => {
    const user = userEvent.setup();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    submitFeedbackMock.mockRejectedValue(new Error('synthetic-access-token'));
    render(<FeedbackDialog onClose={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Voce' }));
    await user.click(screen.getByRole('button', { name: 'Invia segnalazione' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Invio non riuscito. Controlla la connessione e riprova.'
    );
    expect(warning.mock.calls).toEqual([
      ['[Nous Feedback] Submission failed.', { category: 'unexpected', errorType: 'UnknownError' }],
    ]);
  });

  test('does not block submission when optional screenshot capture fails', async () => {
    const user = userEvent.setup();
    captureFeedbackScreenshotMock.mockRejectedValue(new Error('permission denied'));
    submitFeedbackMock.mockResolvedValue({ id: feedbackId, status: 'pending' });
    render(<FeedbackDialog onClose={vi.fn()} />);

    await user.type(
      screen.getByRole('textbox', { name: 'Descrizione' }),
      'La pagina non risponde al click.'
    );
    await user.click(screen.getByRole('button', { name: 'Aggiungi uno screenshot' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Puoi comunque inviare la segnalazione senza allegato.'
    );
    await user.click(screen.getByRole('button', { name: 'Invia segnalazione' }));

    await waitFor(() =>
      expect(submitFeedbackMock).toHaveBeenCalledWith(
        expect.objectContaining({ screenshot: undefined })
      )
    );
  });

  test('keeps keyboard focus inside the modal dialog', async () => {
    const user = userEvent.setup();
    render(<FeedbackDialog onClose={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Segnala un problema' })).toHaveFocus()
    );
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Annulla' })).toHaveFocus();

    await user.tab();
    expect(
      screen
        .getAllByRole('button', { name: 'Chiudi segnalazione' })
        .find(button => button.closest('[role="dialog"]'))
    ).toHaveFocus();
  });
});
