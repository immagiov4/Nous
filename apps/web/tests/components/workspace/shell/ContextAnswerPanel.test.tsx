// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest';

import { deriveLegacyLessonContent } from '@shared/lesson/lessonContent';
import { segmentLessonPlayback } from '@shared/playback/lessonPlayback';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UIMessage } from 'ai';
import { createRef, type ReactNode, StrictMode, useState } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type {
  ContextAnswerState,
  WorkspaceReaderOverlaysModel,
} from '../../../../components/workspace/shell/types.ts';
import type { LearningArtifactRenderPayload, ProjectSnapshot } from '../../../../types.ts';
import { resolveExactAnnotationTarget } from '../../../../utils/learning/sectionAnnotations.ts';
import { playbackSentenceSelector } from '../../../../utils/reader/lessonPlayback.ts';
import {
  buildTestLearningPlan,
  buildTestLesson,
  buildTestProjectMeta,
} from '../../../helpers/learningPlan.ts';
import { playbackQuestion } from '../../../helpers/playbackQuestion.ts';

const defaultChatTransportInstances: Array<{
  prepareSendMessagesRequest?: (args: unknown) => unknown;
}> = [];
const sendMessageMock = vi.fn();
const setMessagesMock = vi.fn();
const stopMock = vi.fn();
const addToolOutputMock = vi.fn();
const useChatMock = vi.fn();
const reportNoteEventMock = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {});
vi.mock('../../../../services/context/contextNoteDiagnostics.ts', () => ({
  createContextNoteDiagnostics: () => ({
    report: reportNoteEventMock,
    measure: (id: string) => (event: object) =>
      reportNoteEventMock(id, { ...event, durationMs: 0 }),
    measureCorrection: (id: string) => (event: object) =>
      reportNoteEventMock(id, { ...event, durationMs: 0 }),
  }),
}));
const lastAssistantMessageIsCompleteWithToolCallsMock = vi.fn<
  (options: { messages: Array<{ parts: Array<{ type: string }> }> }) => boolean
>(() => false);
const generateLessonArtifactDraftMock = vi.fn();
const useMobileKeyboardOffsetMock = vi.fn();
const chatTextComposerProps: Array<{
  disabled?: boolean;
  inputDataTarget?: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  placeholder: string;
  trailingContent?: ReactNode;
  value: string;
}> = [];

vi.mock('@ai-sdk/react', () => ({
  useChat: (...args: unknown[]) => ({ setMessages: setMessagesMock, ...useChatMock(...args) }),
}));

vi.mock('ai', () => ({
  DefaultChatTransport: class DefaultChatTransport {
    prepareSendMessagesRequest?: (args: unknown) => unknown;

    constructor(config: { prepareSendMessagesRequest?: (args: unknown) => unknown }) {
      this.prepareSendMessagesRequest = config.prepareSendMessagesRequest;
      defaultChatTransportInstances.push(this);
    }
  },
  isTextUIPart: (part: { type?: string }) => part?.type === 'text',
  isToolUIPart: (part: { type?: string }) =>
    typeof part?.type === 'string' && part.type.startsWith('tool-'),
  lastAssistantMessageIsCompleteWithToolCalls: lastAssistantMessageIsCompleteWithToolCallsMock,
}));

vi.mock('../../../../components/shared/MarkdownRenderer.tsx', () => ({
  default: ({ content }: { content: string }) => (
    <div data-testid="markdown-renderer">{content}</div>
  ),
}));

vi.mock('../../../../components/workspace/chat/ChatTextComposer.tsx', () => ({
  default: (props: {
    disabled?: boolean;
    inputDataTarget?: string;
    onChange: (value: string) => void;
    onSubmit: () => void;
    placeholder: string;
    submitDataTarget?: string;
    trailingContent?: ReactNode;
    leadingContent?: ReactNode;
    value: string;
  }) => {
    chatTextComposerProps.push(props);
    return (
      <>
        {props.leadingContent}
        {props.trailingContent}
        <input
          data-chat-composer-target={props.inputDataTarget}
          value={props.value}
          onChange={event => props.onChange(event.target.value)}
        />
        <button
          type="button"
          data-testid="chat-text-composer"
          data-chat-composer-target={props.submitDataTarget}
          disabled={props.disabled}
          onClick={props.onSubmit}
        >
          {props.placeholder}
        </button>
      </>
    );
  },
}));

vi.mock('../../../../services/openrouter/transport/config.ts', () => ({
  getBackendUrl: () => 'http://localhost:3301',
}));

vi.mock('../../../../services/auth/supabaseAuth.ts', () => ({
  fetchWithSupabaseAuth: vi.fn(),
}));

vi.mock('../../../../services/openrouter/artifacts/artifactDrafts.ts', () => ({
  generateLessonArtifactDraft: generateLessonArtifactDraftMock,
}));

vi.mock('../../../../hooks/useMobileKeyboardOffset.ts', () => ({
  useMobileKeyboardOffset: useMobileKeyboardOffsetMock,
}));

const { default: ContextAnswerPanel } = await import(
  '../../../../components/workspace/shell/ContextAnswerPanel.tsx'
);

const currentLessonArtifact = {
  summary: {
    id: 'project-1:lesson-1:generated-visual:visual-1',
    kind: 'generated-visual',
    lessonId: 'lesson-1',
    lessonTitle: 'Titolo',
    previewMode: 'thumbnail',
    projectId: 'project-1',
    projectTitle: 'Corso',
    title: 'mappa concettuale',
  },
  visual: {
    id: 'visual-1',
    title: 'mappa_concettuale',
    kind: 'svg',
    code: '<svg viewBox="0 0 680 120"></svg>',
    createdAt: '2026-05-01T10:00:00.000Z',
  },
} as const;

const crossCourseArtifact = {
  summary: {
    id: 'project-2:lesson-2:generated-visual:visual-foreign',
    kind: 'generated-visual',
    lessonId: 'lesson-2',
    lessonTitle: 'Routing',
    previewMode: 'thumbnail',
    projectId: 'project-2',
    projectTitle: 'Reti',
    title: 'diagramma di routing',
  },
  visual: {
    id: 'visual-foreign',
    title: 'diagramma_di_routing',
    kind: 'svg',
    code: '<svg viewBox="0 0 680 120"></svg>',
    createdAt: '2026-05-02T10:00:00.000Z',
  },
} as const;

const otherLessonPdfArtifact: LearningArtifactRenderPayload = {
  image: {
    caption: 'Schema routing',
    dataUrl: 'data:image/png;base64,abc',
    id: 'pdf-image-other-lesson',
    mimeType: 'image/png',
    sourceOrder: 1,
    textAfter: '',
    textBefore: '',
  },
  summary: {
    id: 'project-1:lesson-2:pdf-image:pdf-image-other-lesson',
    kind: 'pdf-image',
    lessonId: 'lesson-2',
    lessonTitle: 'Altra lezione',
    previewMode: 'thumbnail',
    projectId: 'project-1',
    projectTitle: 'Corso',
    title: 'Schema routing',
  },
};

const crossCourseSnapshot: ProjectSnapshot = {
  id: 'project-2',
  version: '1',
  sourceKind: 'document',
  state: 'READING',
  source: null,
  learningPlan: buildTestLearningPlan([
    buildTestLesson({
      generatedVisuals: [crossCourseArtifact.visual],
      id: 'lesson-2',
      title: 'Routing',
    }),
  ]),
  isLearnMode: false,
  userProfile: null,
  syllabus: [],
  activeSectionId: 'lesson-2',
  createdAt: '2026-05-02T10:00:00.000Z',
  updatedAt: '2026-05-02T10:00:00.000Z',
  lastOpenedAt: '2026-05-02T10:00:00.000Z',
};

const replacementDraftArtifact = {
  summary: {
    ...currentLessonArtifact.summary,
    id: 'project-1:lesson-1:generated-visual:visual-2',
    replacementOfArtifactId: currentLessonArtifact.summary.id,
    title: 'mappa concettuale rivista',
  },
  visual: {
    ...currentLessonArtifact.visual,
    createdAt: '2026-05-01T11:00:00.000Z',
    id: 'visual-2',
    title: 'mappa_concettuale_rivista',
  },
} as const;

const generatedDraftArtifact = {
  summary: {
    ...currentLessonArtifact.summary,
    id: 'project-1:lesson-1:generated-visual:visual-new',
    title: 'schema nuovo',
  },
  visual: {
    ...currentLessonArtifact.visual,
    createdAt: '2026-05-01T12:00:00.000Z',
    id: 'visual-new',
    title: 'schema_nuovo',
  },
} as const;

const { default: ContextMenu } = await import('../../../../components/workspace/ContextMenu.tsx');

const buildProps = (contextAnswerOverrides: Partial<ContextAnswerState> = {}) => ({
  contextAnswer: {
    id: 'context-1',
    initialQuestion: 'spiega meglio',
    selectedText: 'G-buffer',
    lessonContent: 'Contenuto G-buffer',
    lessonDescription: 'Descrizione',
    lessonId: 'lesson-1',
    lessonTitle: 'Titolo',
    projectId: 'project-1',
    projectTitle: 'Corso',
    ...contextAnswerOverrides,
  },
  contextAnswerPanelRef: createRef<HTMLDivElement>(),
  contextAnswerSize: { width: 360, height: 280 },
  handleContextAnswerResizeStart: vi.fn(),
  isDarkMode: false,
  isMobileViewport: false,
  libraryAssistantDataSource: {
    attachedContextRefs: [],
    folders: [],
    loadProjectsById: vi.fn(async () => []),
    projects: [],
    tree: {
      descendantProjectIdsByFolderId: {},
      folderById: {},
      placementByProjectId: {},
      rootNodes: [],
    },
  },
  onClose: vi.fn(),
  onOpenLibraryReference: vi.fn(),
  onSaveConversationNote: vi.fn(),
  onUpdateConversationNote: vi.fn(),
  currentLessonArtifactPayloads: [currentLessonArtifact],
});

const renderPlaybackComposer = (
  send: (text: string) => void,
  disabled: boolean,
  stopResponse?: () => void,
  tools?: ReactNode
) => (
  <ContextMenu
    type="lesson"
    placement="desktop-floating"
    selectedText=""
    isLoading={disabled}
    lessonCreationBlockReason={null}
    onAsk={send}
    onClose={vi.fn()}
    onCreateLesson={vi.fn()}
    onDeleteAnnotation={vi.fn()}
    onHighlight={vi.fn()}
    onSaveNote={vi.fn()}
    playbackComposer={{
      value: 'Un altro esempio?',
      noteMode: false,
      onChange: vi.fn(),
      onToggleNote: vi.fn(),
      onSubmit: () => send('Un altro esempio?'),
      onStopResponse: stopResponse,
      tools,
    }}
  />
);

describe('ContextAnswerPanel', () => {
  test.each([
    'lesson',
    'selection',
    'annotation',
  ] as const)('uses an advertised ID and app-owned quotation in %s scope', async contextScope => {
    const user = userEvent.setup();
    const props = buildProps({
      contextScope,
      lessonContent: 'First sentence. Second sentence.',
      selectedText: contextScope === 'lesson' ? '' : 'First sentence.',
    });
    const save = vi.fn().mockResolvedValue({ saved: true, merged: false, annotationId: 'id-note' });
    const chat = {
      addToolOutput: addToolOutputMock,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    };
    useChatMock.mockReturnValue(chat);
    const view = render(<ContextAnswerPanel {...props} onSaveConversationNote={save} />);
    const options = useChatMock.mock.lastCall?.[0];
    const transport = options.transport as unknown as {
      prepareSendMessagesRequest: (args: unknown) => {
        body: { noteCatalog: { records: Array<{ id?: string; text: string }> } };
      };
    };
    const body = (
      await transport.prepareSendMessagesRequest({
        id: 'test',
        messages: [],
        headers: {},
      })
    ).body;
    const id = body.noteCatalog.records.find(entry => entry.id === 'p1')?.id;
    expect(id).toBeTruthy();
    const input = {
      passageId: id,
      selectedTextDraft: 'Forged quote.',
      noteDraft: 'Useful extra clarification.',
      rationale: 'Explains why.',
    };
    await act(async () =>
      options.onToolCall({
        toolCall: {
          dynamic: false,
          toolName: 'requestAddToNotes',
          toolCallId: 'id-proposal',
          input,
        },
      })
    );
    expect(addToolOutputMock).not.toHaveBeenCalled();
    useChatMock.mockReturnValue({
      ...chat,
      messages: [
        {
          id: 'assistant',
          role: 'assistant',
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'id-proposal',
              state: 'input-available',
              input,
            },
          ],
        },
      ],
    });
    view.rerender(<ContextAnswerPanel {...props} onSaveConversationNote={save} />);
    expect(screen.getByText('"Second sentence."')).toBeInTheDocument();
    expect(screen.queryByText('"Forged quote."')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Aggiungi alle note' }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][1]).toMatchObject({
      selectedText: 'Second sentence.',
      selectedTextStart: 16,
    });
  });

  test('rejects an old request ID after the lesson source changes and asks for a fresh view', async () => {
    const chat = {
      addToolOutput: addToolOutputMock,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    };
    useChatMock.mockReturnValue(chat);
    const props = buildProps({ lessonContent: 'Original sentence.', selectedText: '' });
    const view = render(<ContextAnswerPanel {...props} />);
    const options = useChatMock.mock.lastCall?.[0];
    const transport = options.transport as unknown as {
      prepareSendMessagesRequest: (args: unknown) => {
        body: { noteCatalog: { records: Array<{ id?: string }> } };
      };
    };
    const id = (
      await transport.prepareSendMessagesRequest({ id: 'test', messages: [], headers: {} })
    ).body.noteCatalog.records[0].id;
    view.rerender(
      <ContextAnswerPanel
        {...props}
        contextAnswer={{ ...props.contextAnswer, lessonContent: 'Changed sentence.' }}
      />
    );
    await act(async () =>
      useChatMock.mock.lastCall?.[0].onToolCall({
        toolCall: {
          dynamic: false,
          toolName: 'requestAddToNotes',
          toolCallId: 'stale',
          input: { passageId: id, noteDraft: 'A draft.', rationale: 'Useful.' },
        },
      })
    );
    expect(addToolOutputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        output: {
          status: 'validation_error',
          code: 'stale_context',
          recovery: 'refresh_context',
          availablePassageIds: [],
        },
      })
    );
    expect(props.onSaveConversationNote).not.toHaveBeenCalled();
  });

  test('makes note unavailability explicit and disables its preference for a code-only lesson', async () => {
    const user = userEvent.setup();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    render(
      <ContextAnswerPanel
        {...buildProps({ lessonContent: '```js\nconst x=1;\n```', selectedText: '' })}
      />
    );
    await user.click(screen.getByRole('button', { name: 'Apri strumenti conversazione' }));
    expect(screen.getByRole('menuitemcheckbox', { name: /Annota/ })).toBeDisabled();
    expect(
      screen.getByText('La lezione non contiene passaggi a cui collegare una nota.')
    ).toBeInTheDocument();
  });

  test.each([
    false,
    true,
  ])('restores a pending compact ID after remount and rejects changed source: changed=%s', async changed => {
    const props = buildProps({
      contextScope: 'lesson',
      selectedText: '',
      lessonContent: 'First sentence. Second sentence.',
    });
    const chat = {
      addToolOutput: addToolOutputMock,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    };
    useChatMock.mockReturnValue(chat);
    const first = render(<ContextAnswerPanel {...props} />);
    const transport = defaultChatTransportInstances.at(-1);
    const request = (await transport?.prepareSendMessagesRequest?.({
      id: 'snapshot',
      messages: [],
    })) as { body: { noteCatalog: { snapshotId: string } } };
    first.unmount();
    useChatMock.mockReturnValue({
      ...chat,
      messages: [
        {
          id: 'pending-parent',
          role: 'assistant',
          metadata: { contextNoteSnapshotId: request.body.noteCatalog.snapshotId },
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'pending-id',
              state: 'input-available',
              input: {
                passageId: 'p1',
                noteDraft: 'Useful draft.',
                rationale: 'Clarifies the lesson.',
              },
            },
          ],
        },
      ],
    });
    render(
      <ContextAnswerPanel
        {...props}
        contextAnswer={{
          ...props.contextAnswer,
          lessonContent: changed
            ? 'Different first sentence. Different second sentence.'
            : props.contextAnswer.lessonContent,
        }}
      />
    );
    if (changed) {
      await waitFor(() =>
        expect(addToolOutputMock).toHaveBeenCalledWith(
          expect.objectContaining({
            output: {
              status: 'validation_error',
              code: 'stale_context',
              recovery: 'refresh_context',
              availablePassageIds: [],
            },
          })
        )
      );
      expect(screen.queryByRole('button', { name: 'Aggiungi alle note' })).not.toBeInTheDocument();
      expect(screen.queryByText('"Different second sentence."')).not.toBeInTheDocument();
    } else {
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Aggiungi alle note' })).toBeEnabled()
      );
      expect(screen.getByText('"Second sentence."')).toBeInTheDocument();
      expect(addToolOutputMock).not.toHaveBeenCalled();
    }
  });

  test('rejects an invented passage ID with current actionable IDs and no fallback', async () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    const props = buildProps({
      lessonContent: 'A valid source sentence.',
      selectedText: 'A valid source sentence.',
    });
    render(<ContextAnswerPanel {...props} />);
    await act(async () =>
      useChatMock.mock.lastCall?.[0].onToolCall({
        toolCall: {
          dynamic: false,
          toolName: 'requestAddToNotes',
          toolCallId: 'bad-id',
          input: { passageId: 'invented', noteDraft: 'Keep this.', rationale: 'Useful.' },
        },
      })
    );
    expect(addToolOutputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        output: expect.objectContaining({
          status: 'validation_error',
          code: 'unknown_passage',
          recovery: 'choose_passage',
          availablePassageIds: [expect.any(String), expect.any(String)],
        }),
      })
    );
    expect(props.onSaveConversationNote).not.toHaveBeenCalled();
  });

  test.each([
    '',
    undefined,
  ])('carries the frozen playback context through chat, artifact creation and replacement (prompt: %s)', async revisionPrompt => {
    const user = userEvent.setup();
    const readPlaybackContext = vi.fn(() => playbackQuestion);
    const question =
      'creami una mappa di questa cosa che sta essendo mostrata in questo momento, del controller… un flowchart';
    const userMessages: UIMessage[] = [
      { id: 'question', role: 'user', parts: [{ type: 'text', text: question }] },
    ];
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: userMessages,
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    generateLessonArtifactDraftMock
      .mockResolvedValueOnce({
        artifactId: generatedDraftArtifact.summary.id,
        payload: generatedDraftArtifact,
        visual: generatedDraftArtifact.visual,
      })
      .mockResolvedValueOnce({
        artifactId: replacementDraftArtifact.summary.id,
        payload: {
          ...replacementDraftArtifact,
          summary: {
            ...replacementDraftArtifact.summary,
            replacementOfArtifactId: generatedDraftArtifact.summary.id,
          },
        },
        visual: replacementDraftArtifact.visual,
      });
    render(
      <ContextAnswerPanel
        {...buildProps({ initialQuestion: question, playbackContext: playbackQuestion })}
        readPlaybackContext={readPlaybackContext}
      />
    );
    const request = (await defaultChatTransportInstances
      .at(-1)
      ?.prepareSendMessagesRequest?.({ id: 'chat', messages: [] })) as {
      body: Record<string, unknown>;
    };
    expect(request.body).toMatchObject({
      playbackContext: playbackQuestion,
      lessonTitle: 'Titolo',
      projectTitle: 'Corso',
    });
    expect(screen.getByText('Individuare il controller di dominio')).toBeInTheDocument();
    const call = async (input: unknown, id: string) =>
      act(async () => {
        await useChatMock.mock.lastCall?.[0].onToolCall({
          toolCall: {
            dynamic: false,
            toolName: 'generateCurrentLessonArtifact',
            toolCallId: id,
            input,
          },
        });
      });
    await call({ prompt: 'Mappa del controller', requestedVisualKind: 'scene' }, 'create-playback');
    expect(generateLessonArtifactDraftMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        playbackContext: playbackQuestion,
        mode: 'new',
        userRequest: question,
        lesson: expect.objectContaining({
          id: 'lesson-1',
          title: 'Titolo',
          content: 'Contenuto G-buffer',
        }),
      })
    );
    const followUp = 'Rigenera la mappa dei sei passi visibili.';
    const nextPlayback = {
      ...playbackQuestion,
      voiceTime: 6,
      heardSentence: 'Il server valuta i permessi.',
      visual: {
        ...playbackQuestion.visual,
        highlighted: [{ id: 'item:5', text: 'Valutazione dei permessi' }],
      },
    };
    readPlaybackContext.mockReturnValue(nextPlayback);
    await user.type(screen.getByRole('textbox'), followUp);
    await user.click(screen.getByTestId('chat-text-composer'));
    userMessages.push({ id: 'follow-up', role: 'user', parts: [{ type: 'text', text: followUp }] });
    const followUpRequest = (await defaultChatTransportInstances
      .at(-1)
      ?.prepareSendMessagesRequest?.({ id: 'chat', messages: userMessages })) as {
      body: Record<string, unknown>;
    };
    expect(followUpRequest.body.playbackContext).toEqual(nextPlayback);
    // Later movement during the response cannot change the context of its artifact tool.
    readPlaybackContext.mockReturnValue({ ...nextPlayback, voiceTime: 10 });
    await call(
      {
        prompt: revisionPrompt,
        sourceArtifactId: generatedDraftArtifact.summary.id,
        revisionInstructions: 'Mantieni tutti i sei passi',
      },
      'revise-playback'
    );
    expect(addToolOutputMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        toolCallId: 'revise-playback',
        output: expect.objectContaining({ artifactId: replacementDraftArtifact.summary.id }),
      })
    );
    expect(generateLessonArtifactDraftMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        playbackContext: nextPlayback,
        userRequest: `${question}\n\n${followUp}`,
        mode: 'replacement-draft',
        prompt: `${question}\n\n${followUp}`,
        sourceArtifact: generatedDraftArtifact,
        revisionInstructions: 'Mantieni tutti i sei passi',
      })
    );
  });
  beforeEach(() => {
    defaultChatTransportInstances.length = 0;
    sendMessageMock.mockReset();
    setMessagesMock.mockReset();
    stopMock.mockReset();
    addToolOutputMock.mockReset();
    useChatMock.mockReset();
    lastAssistantMessageIsCompleteWithToolCallsMock.mockReset();
    lastAssistantMessageIsCompleteWithToolCallsMock.mockReturnValue(false);
    generateLessonArtifactDraftMock.mockReset();
    useMobileKeyboardOffsetMock.mockReset();
    useMobileKeyboardOffsetMock.mockReturnValue({ keyboardOffset: 0, viewportHeight: 768 });
    chatTextComposerProps.length = 0;
  });

  test('closing conversation tools returns focus to the supplied playback surface', async () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    const surface = document.createElement('div');
    surface.tabIndex = -1;
    document.body.append(surface);
    render(
      <ContextAnswerPanel
        {...buildProps()}
        onOverlayClose={() => surface.focus({ preventScroll: true })}
      />
    );
    const user = userEvent.setup();
    const tools = screen.getByRole('button', { name: 'Apri strumenti conversazione' });
    await user.click(tools);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    await user.click(tools);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(surface).toHaveFocus();
    surface.remove();
  });

  test('waits for transcription before sending the initial question', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    const props = buildProps({ id: 'spoken-transcription', initialQuestion: '' });
    const view = render(<ContextAnswerPanel {...props} pendingQuestion />);
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Sto trascrivendo la domanda');
    view.rerender(
      <ContextAnswerPanel
        {...props}
        contextAnswer={{ ...props.contextAnswer, initialQuestion: 'La domanda dettata' }}
      />
    );
    expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith({ text: 'La domanda dettata' });
  });

  test.each([
    false,
    true,
  ])('keeps playback tools and the only streaming stop in the external composer on mobile=%s', async mobile => {
    const user = userEvent.setup();
    let chatStatus: 'ready' | 'streaming' = 'ready';
    useChatMock.mockImplementation(() => ({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: chatStatus,
      stop: stopMock,
    }));
    const portal = document.createElement('div');
    document.body.append(portal);
    const props = {
      ...buildProps({ id: 'external-composer' }),
      isMobileViewport: mobile,
      docked: true,
      composerPortal: portal,
      renderComposer: renderPlaybackComposer,
    };
    const view = render(<ContextAnswerPanel {...props} />);
    try {
      const tools = screen.getByRole('button', { name: 'Apri strumenti conversazione' });
      expect(portal).toContainElement(tools);
      expect(view.container).not.toContainElement(tools);
      await user.click(tools);
      const toggles = screen.getAllByRole('menuitemcheckbox');
      expect(toggles).toHaveLength(3);
      for (const toggle of toggles) {
        expect(toggle).toHaveAttribute('aria-checked', 'false');
        await user.click(toggle);
        expect(toggle).toHaveAttribute('aria-checked', 'true');
      }
      await user.click(tools);
      await user.click(tools);
      for (const toggle of screen.getAllByRole('menuitemcheckbox')) {
        expect(toggle).toHaveAttribute('aria-checked', 'true');
      }
      await user.click(screen.getByRole('button', { name: 'Invia domanda' }));
      expect(sendMessageMock).toHaveBeenLastCalledWith({ text: 'Un altro esempio?' });
      const request = (await defaultChatTransportInstances[0]?.prepareSendMessagesRequest?.({
        id: 'external-composer',
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Un altro esempio?' }] }],
      })) as { body?: { toolPreferences?: unknown } };
      expect(request.body?.toolPreferences).toEqual({
        annotate: true,
        generateArtifacts: true,
        webSearch: true,
      });
      chatStatus = 'streaming';
      view.rerender(<ContextAnswerPanel {...props} />);
      const stops = screen.getAllByRole('button', { name: /^(Cancel|Annulla)$/i });
      expect(stops).toHaveLength(1);
      expect(portal).toContainElement(stops[0]);
      expect(view.container).not.toContainElement(stops[0]);
      await user.click(stops[0]);
      await user.click(stops[0]);
      expect(stopMock).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
      portal.remove();
    }
  });

  test('renders the mobile follow-up as a full-width bottom sheet that shrinks above the keyboard', () => {
    useMobileKeyboardOffsetMock.mockReturnValue({ keyboardOffset: 240, viewportHeight: 528 });
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    const { container } = render(<ContextAnswerPanel {...buildProps()} isMobileViewport={true} />);

    const panel = container.querySelector<HTMLElement>('[data-context-answer-panel="true"]');
    expect(panel).not.toBeNull();
    expect(panel).toHaveClass(
      'inset-x-0',
      'h-[80dvh]',
      'rounded-t-[2rem]',
      'rounded-b-none',
      'border-x-0',
      'border-b-0'
    );
    expect(panel).not.toHaveClass('inset-x-3', 'top-24', 'rounded-2xl');
    expect(panel?.style.bottom).toBe('240px');
    expect(panel?.style.height).toBe('');
    expect(panel?.style.maxHeight).toBe('528px');
    expect(screen.getByRole('button', { name: 'Chiudi' })).toHaveClass('right-4', 'top-4');
    expect(screen.queryByRole('button', { name: 'Ridimensiona pannello risposta' })).toBeNull();
  });

  test.each([
    ['replacement-draft', false],
    ['new', true],
  ])('continues after retrieval and %s generation: %s', (mode, shouldContinue) => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    lastAssistantMessageIsCompleteWithToolCallsMock.mockReturnValue(true);
    render(<ContextAnswerPanel {...buildProps()} />);
    const messages = [
      {
        id: 'assistant-generated',
        role: 'assistant',
        parts: [
          { type: 'step-start' },
          {
            type: 'tool-getCurrentLessonArtifacts',
            toolCallId: 'retrieve',
            state: 'output-available',
            input: {},
            output: { artifacts: [] },
          },
          { type: 'step-start' },
          {
            type: 'tool-generateCurrentLessonArtifact',
            toolCallId: 'generate',
            state: 'output-available',
            input: { mode, prompt: 'Crea uno schema.' },
            output: { artifactId: 'generated' },
          },
        ],
      },
    ];
    expect(useChatMock.mock.lastCall?.[0].sendAutomaticallyWhen({ messages })).toBe(shouldContinue);
  });

  test.each([
    { saved: true, laterStep: false, shouldContinue: false },
    { saved: false, laterStep: false, shouldContinue: false },
    { saved: true, laterStep: true, shouldContinue: true },
  ])('continues after note output only when appropriate: %j', ({
    saved,
    laterStep,
    shouldContinue,
  }) => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    lastAssistantMessageIsCompleteWithToolCallsMock.mockReturnValue(true);
    render(<ContextAnswerPanel {...buildProps()} />);
    const retrieval = {
      type: 'tool-getCurrentLessonArtifacts',
      toolCallId: 'retrieve',
      state: 'output-available',
      input: {},
      output: { artifacts: [] },
    };
    const messages = [
      {
        id: 'assistant-note',
        role: 'assistant',
        parts: [
          { type: 'step-start' },
          retrieval,
          { type: 'step-start' },
          {
            type: 'tool-requestAddToNotes',
            toolCallId: 'save',
            state: 'output-available',
            input: {},
            output: { approved: true, mode: 'new', saved },
          },
          ...(laterStep ? [{ type: 'step-start' }, retrieval] : [retrieval]),
        ],
      },
    ];
    expect(useChatMock.mock.lastCall?.[0].sendAutomaticallyWhen({ messages })).toBe(shouldContinue);
  });
  test('dismisses the mobile keyboard on follow-up submit so streaming can use the 80% sheet', async () => {
    const user = userEvent.setup();
    useMobileKeyboardOffsetMock.mockReturnValue({ keyboardOffset: 240, viewportHeight: 528 });
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Risposta iniziale', state: 'done' }],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    const { container, rerender } = render(
      <ContextAnswerPanel {...buildProps()} isMobileViewport={true} />
    );
    const input = screen.getByRole('textbox');
    await user.type(input, 'Un esempio breve');
    expect(input).toHaveFocus();

    act(() => chatTextComposerProps.at(-1)?.onSubmit());

    expect(input).not.toHaveFocus();
    expect(sendMessageMock).toHaveBeenLastCalledWith({ text: 'Un esempio breve' });

    useMobileKeyboardOffsetMock.mockReturnValue({ keyboardOffset: 0, viewportHeight: 844 });
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-2',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Risposta in streaming', state: 'streaming' }],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'streaming',
    });
    rerender(<ContextAnswerPanel {...buildProps()} isMobileViewport={true} />);

    const panel = container.querySelector<HTMLElement>('[data-context-answer-panel="true"]');
    expect(panel).toHaveClass('h-[80dvh]');
    expect(panel?.style.bottom).toBe('0px');
    expect(panel?.style.maxHeight).toBe('844px');
    expect(screen.getByText('Risposta in streaming')).toBeInTheDocument();
  });

  test('stops a streaming response once from the keyboard without sending or clearing the next draft', async () => {
    const user = userEvent.setup();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-streaming',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Risposta parziale', state: 'streaming' }],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'streaming',
      stop: stopMock,
    });

    render(<ContextAnswerPanel {...buildProps()} />);

    expect(
      screen.getByRole('button', { name: 'Apri strumenti conversazione' })
    ).toBeInTheDocument();
    const input = screen.getByRole('textbox');
    await user.type(input, 'Conserva questo follow-up');
    const stopButton = screen.getByRole('button', { name: /^(Cancel|Annulla)$/i });
    stopButton.focus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');

    expect(stopMock).toHaveBeenCalledOnce();
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(input).toHaveValue('Conserva questo follow-up');
    expect(screen.getByText('Risposta parziale')).toBeInTheDocument();
    expect(stopButton).toBeDisabled();
    expect(stopButton).toHaveAttribute('aria-busy', 'true');
    expect(chatTextComposerProps.at(-1)?.disabled).toBe(true);
    await user.click(screen.getByTestId('chat-text-composer'));
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  test('moves focus from the submitted send button to Stop', async () => {
    const user = userEvent.setup();
    let chatStatus: 'ready' | 'streaming' = 'ready';
    useChatMock.mockImplementation(() => ({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: chatStatus,
      stop: stopMock,
    }));
    const props = buildProps();
    const { rerender } = render(<ContextAnswerPanel {...props} />);
    await user.type(screen.getByRole('textbox'), 'Domanda da tastiera');
    const sendButton = screen.getByTestId('chat-text-composer');
    sendButton.focus();
    await user.keyboard('{Enter}');

    chatStatus = 'streaming';
    rerender(<ContextAnswerPanel {...props} />);

    const stopButton = screen.getByRole('button', { name: /^(Cancel|Annulla)$/i });
    expect(stopButton).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(stopMock).toHaveBeenCalledOnce();

    chatStatus = 'ready';
    rerender(<ContextAnswerPanel {...props} />);
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  test('hands focus between an external submit button, Stop, and the external input', async () => {
    const user = userEvent.setup();
    let chatStatus: 'ready' | 'streaming' = 'ready';
    useChatMock.mockImplementation(() => ({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: chatStatus,
      stop: stopMock,
    }));
    const portal = document.createElement('div');
    document.body.append(portal);
    const props = {
      ...buildProps({ id: 'external-focus' }),
      isMobileViewport: false,
      docked: true,
      composerPortal: portal,
      renderComposer: renderPlaybackComposer,
    };
    const view = render(<ContextAnswerPanel {...props} />);
    try {
      const submit = screen.getByRole('button', { name: 'Invia domanda' });
      submit.focus();
      await user.keyboard('{Enter}');
      chatStatus = 'streaming';
      view.rerender(<ContextAnswerPanel {...props} />);
      const stop = screen.getByRole('button', { name: /^(Cancel|Annulla)$/i });
      expect(stop).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(stopMock).toHaveBeenCalledOnce();
      chatStatus = 'ready';
      view.rerender(<ContextAnswerPanel {...props} />);
      expect(screen.getByRole('textbox')).toHaveFocus();
      expect(screen.getAllByRole('textbox')).toHaveLength(1);
    } finally {
      view.unmount();
      portal.remove();
    }
  });

  test.each([
    'scene',
    'image',
    'html',
  ] as const)('forwards the requested %s format from a contextual tool call', async requestedVisualKind => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [
        {
          id: 'assistant-current-format',
          role: 'assistant',
          parts: [
            {
              type: 'tool-generateCurrentLessonArtifact',
              toolCallId: 'current-format',
              state: 'output-available',
              input: {},
              output: { artifactId: generatedDraftArtifact.summary.id },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
      stop: stopMock,
    });
    const draft =
      requestedVisualKind === 'scene'
        ? {
            ...generatedDraftArtifact,
            visual: {
              ...generatedDraftArtifact.visual,
              kind: 'scene' as const,
              code: '',
              scene: {
                type: 'comparison' as const,
                title: 'Evaporazione e condensazione',
                body: '',
                items: [],
                note: '',
                quote: '',
                groups: [
                  { label: 'Evaporazione', items: ['Acqua in vapore'], icons: ['point'] },
                  { label: 'Condensazione', items: ['Vapore in gocce'], icons: ['point'] },
                ],
                relation: { kind: 'versus' as const, label: 'confronto', evidence: '' },
              },
            },
          }
        : generatedDraftArtifact;
    generateLessonArtifactDraftMock.mockResolvedValue({
      artifactId: generatedDraftArtifact.summary.id,
      payload: draft,
      visual: draft.visual,
    });
    render(<ContextAnswerPanel {...buildProps()} />);
    await act(async () => {
      await useChatMock.mock.lastCall?.[0].onToolCall({
        toolCall: {
          dynamic: false,
          toolName: 'generateCurrentLessonArtifact',
          toolCallId: 'current-format',
          input: { mode: 'new', prompt: 'Mostra il concetto.', requestedVisualKind },
        },
      });
    });
    if (requestedVisualKind === 'scene') {
      await userEvent.setup().click(screen.getByRole('button', { name: /Apri schema nuovo/i }));
      expect(
        await screen.findAllByRole('heading', { name: 'Evaporazione e condensazione' })
      ).not.toHaveLength(0);
      expect(document.querySelector('.lesson-scene .type-comparison')).not.toBeNull();
    }
    expect(generateLessonArtifactDraftMock).toHaveBeenCalledWith(
      expect.objectContaining({ requestedVisualKind })
    );
    expect(addToolOutputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: 'current-format',
        output: expect.objectContaining({
          artifactId: generatedDraftArtifact.summary.id,
        }),
      })
    );
  });

  test('does not revive a stopped artifact tool when a follow-up starts', async () => {
    const user = userEvent.setup();
    let resolveDraft: (draft: typeof generatedDraftArtifact) => void = () => {};
    const draftRequest = new Promise<typeof generatedDraftArtifact>(resolve => {
      resolveDraft = resolve;
    });
    generateLessonArtifactDraftMock.mockReturnValue(draftRequest);
    const capturedChatOptions: Array<{
      onToolCall: (args: {
        toolCall: {
          dynamic: false;
          input: { mode: 'new'; prompt: string };
          toolCallId: string;
          toolName: 'generateCurrentLessonArtifact';
        };
      }) => Promise<void>;
      sendAutomaticallyWhen: (args: { messages: [] }) => boolean;
    }> = [];
    let chatStatus: 'ready' | 'streaming' = 'streaming';
    useChatMock.mockImplementation(options => {
      capturedChatOptions.push(options);
      return {
        addToolOutput: addToolOutputMock,
        error: undefined,
        messages: [
          {
            id: 'assistant-deferred-tool',
            role: 'assistant',
            parts: [{ type: 'text', text: 'Risposta parziale', state: 'streaming' }],
          },
        ],
        sendMessage: sendMessageMock,
        status: chatStatus,
        stop: stopMock,
      };
    });
    const props = buildProps();
    const { rerender } = render(<ContextAnswerPanel {...props} />);
    const chatOptions = capturedChatOptions[0];
    expect(chatOptions).toBeDefined();
    if (!chatOptions) throw new Error('Context chat options were not captured.');
    let toolCallRequest: Promise<void> | undefined;

    act(() => {
      toolCallRequest = chatOptions.onToolCall({
        toolCall: {
          dynamic: false,
          input: { mode: 'new', prompt: 'Crea uno schema.' },
          toolCallId: 'deferred-context-artifact',
          toolName: 'generateCurrentLessonArtifact',
        },
      });
    });
    await user.click(screen.getByRole('button', { name: /^(Cancel|Annulla)$/i }));
    expect(addToolOutputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'output-error',
        toolCallId: 'deferred-context-artifact',
      })
    );
    chatStatus = 'ready';
    rerender(<ContextAnswerPanel {...props} />);
    sendMessageMock.mockClear();
    await user.type(screen.getByRole('textbox'), 'Nuovo follow-up');
    await user.click(screen.getByTestId('chat-text-composer'));
    expect(sendMessageMock).toHaveBeenCalledWith({ text: 'Nuovo follow-up' });
    await act(async () => {
      resolveDraft(generatedDraftArtifact);
      await toolCallRequest;
    });

    expect(stopMock).toHaveBeenCalledOnce();
    expect(addToolOutputMock).toHaveBeenCalledOnce();
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'generateCurrentLessonArtifact',
      toolCallId: 'deferred-context-artifact',
      state: 'output-error',
      errorText: expect.stringMatching(/^(Cancelled|Annullato)$/),
    });
    expect(chatOptions.sendAutomaticallyWhen({ messages: [] })).toBe(false);
    expect(screen.queryByRole('button', { name: /Apri schema nuovo/i })).not.toBeInTheDocument();
  });

  test('drops a deferred artifact result after the context panel unmounts', async () => {
    let resolveDraft: (draft: typeof generatedDraftArtifact) => void = () => {};
    const draftRequest = new Promise<typeof generatedDraftArtifact>(resolve => {
      resolveDraft = resolve;
    });
    generateLessonArtifactDraftMock.mockReturnValue(draftRequest);
    let onToolCall:
      | ((args: {
          toolCall: {
            dynamic: false;
            input: { mode: 'new'; prompt: string };
            toolCallId: string;
            toolName: 'generateCurrentLessonArtifact';
          };
        }) => Promise<void>)
      | undefined;
    useChatMock.mockImplementation(options => {
      onToolCall = options.onToolCall;
      return {
        addToolOutput: addToolOutputMock,
        error: undefined,
        messages: [],
        sendMessage: sendMessageMock,
        status: 'streaming',
        stop: stopMock,
      };
    });
    const { unmount } = render(<ContextAnswerPanel {...buildProps()} />);
    let toolCallRequest: Promise<void> | undefined;

    act(() => {
      toolCallRequest = onToolCall?.({
        toolCall: {
          dynamic: false,
          input: { mode: 'new', prompt: 'Crea uno schema.' },
          toolCallId: 'unmounted-context-artifact',
          toolName: 'generateCurrentLessonArtifact',
        },
      });
    });
    unmount();
    await act(async () => {
      resolveDraft(generatedDraftArtifact);
      await toolCallRequest;
    });

    expect(addToolOutputMock).not.toHaveBeenCalled();
  });

  test('preserves the desktop panel placement, size, and resize handle', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    const { container } = render(<ContextAnswerPanel {...buildProps()} />);

    const panel = container.querySelector<HTMLElement>('[data-context-answer-panel="true"]');
    expect(panel).not.toBeNull();
    expect(panel).toHaveClass('right-8', 'top-6', 'rounded-2xl', 'slide-in-from-bottom-10');
    expect(panel).not.toHaveClass('inset-x-0', 'rounded-b-none');
    expect(panel?.style.width).toBe('360px');
    expect(panel?.style.height).toBe('280px');
    expect(
      screen.getByRole('button', { name: 'Ridimensiona pannello risposta' })
    ).toBeInTheDocument();
  });

  test('auto-submits the initial question only once under StrictMode', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(
      <StrictMode>
        <ContextAnswerPanel {...buildProps({ id: 'context-strict-mode' })} />
      </StrictMode>
    );

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenCalledWith({ text: 'spiega meglio' });
  });

  test('renders streaming assistant text through the markdown renderer during streaming', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'spiega meglio', state: 'done' }],
        },
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Risposta in corso', state: 'streaming' }],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'streaming',
    });

    render(<ContextAnswerPanel {...buildProps()} />);

    expect(screen.getByText('Risposta in corso')).toBeInTheDocument();
    expect(screen.getByTestId('markdown-renderer')).toBeInTheDocument();
  });

  test('keeps the panel open and shows a stable error when a request fails', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: new Error('Sensitive backend failure'),
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    const { container } = render(<ContextAnswerPanel {...buildProps()} />);

    expect(container.querySelector('[data-context-answer-panel="true"]')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Non è stato possibile ottenere una risposta. Riprova tra poco.'
    );
    expect(screen.queryByText('Sensitive backend failure')).toBeNull();
  });

  test('keeps assistant text after the note tool below the note card', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [
            { type: 'text', text: 'Prima della nota.', state: 'done' },
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'tool-1',
              state: 'input-available',
              input: {
                noteDraft: 'Nota finale',
                rationale: 'Vale la pena salvarla.',
                selectedTextDraft: 'G-buffer',
              },
            },
            { type: 'text', text: 'Dopo la nota.', state: 'done' },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    const { container } = render(<ContextAnswerPanel {...buildProps()} />);

    const markdownBlocks = screen.getAllByTestId('markdown-renderer');
    const primaBlock = markdownBlocks.find(b => b.textContent?.includes('Prima della nota.'));
    const dopoBlock = markdownBlocks.find(b => b.textContent?.includes('Dopo la nota.'));
    expect(primaBlock).toBeTruthy();
    expect(dopoBlock).toBeTruthy();

    const renderedText = container.textContent || '';
    expect(renderedText.indexOf('Prima della nota.')).toBeLessThan(
      renderedText.indexOf('Vuoi aggiungerlo alle note?')
    );
    expect(renderedText.indexOf('Vuoi aggiungerlo alle note?')).toBeLessThan(
      renderedText.indexOf('Dopo la nota.')
    );
  });

  test('blocks the follow-up composer while requestAddToNotes awaits a decision', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'tool-1',
              state: 'input-available',
              input: {
                noteDraft: 'Nota finale',
                rationale: 'Vale la pena salvarla.',
                selectedTextDraft: 'G-buffer',
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(<ContextAnswerPanel {...buildProps()} />);

    expect(screen.getByTestId('chat-text-composer')).toBeDisabled();
    expect(chatTextComposerProps.at(-1)?.disabled).toBe(true);
    expect(chatTextComposerProps.at(-1)?.placeholder).toMatch(/Accetta o rifiuta la nota/i);
  });

  test('offers speech input in the follow-up composer', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(<ContextAnswerPanel {...buildProps()} />);

    expect(screen.getByRole('button', { name: 'Avvia dettatura' })).toBeInTheDocument();
  });

  test('does not send a frontend model override with context chat requests', async () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(<ContextAnswerPanel {...buildProps()} />);

    const transport = await defaultChatTransportInstances[0];
    expect(transport?.prepareSendMessagesRequest).toBeTypeOf('function');

    const request = (await transport?.prepareSendMessagesRequest?.({
      headers: { 'X-Existing-Header': 'kept' },
      id: 'chat-1',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'spiega meglio' }] }],
    })) as { body?: Record<string, unknown>; headers?: Record<string, string> };

    expect(request.body?.modelOverride).toBeUndefined();
    expect(request.headers).toEqual({ 'X-Existing-Header': 'kept' });
  });

  test('keeps lesson sources out of the follow-up header and sends provenance without file contents', async () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    const documentSourceReferences: NonNullable<ContextAnswerState['documentSourceReferences']> = [
      {
        chunkIds: ['source-01:chunk-a'],
        file: {
          data: 'PDF-DATA-MUST-NOT-BE-SENT',
          mimeType: 'application/pdf',
          name: '01.pdf',
          sourceId: 'source-01',
        },
        kind: 'pdf',
        name: '01.pdf',
        pageStart: 2,
        sourceId: 'source-01',
      },
      {
        chunkIds: ['source-049:chunk-final'],
        file: {
          data: 'FINAL-PDF-DATA-MUST-NOT-BE-SENT',
          mimeType: 'application/pdf',
          name: '049.pdf',
          sourceId: 'source-049',
        },
        kind: 'pdf',
        name: '049.pdf',
        pageEnd: 12,
        pageStart: 11,
        sourceId: 'source-049',
      },
    ];

    render(<ContextAnswerPanel {...buildProps({ documentSourceReferences })} />);

    expect(screen.queryByText(/2 (sources|fonti)/i)).not.toBeInTheDocument();
    expect(screen.queryByTitle('01.pdf, 049.pdf')).not.toBeInTheDocument();

    const request = (await defaultChatTransportInstances[0]?.prepareSendMessagesRequest?.({
      id: 'chat-sources',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'cita la fonte finale' }] }],
    })) as { body?: Record<string, unknown> };

    expect(request.body?.sourceReferences).toEqual([
      {
        chunkIds: ['source-01:chunk-a'],
        name: '01.pdf',
        pageEnd: undefined,
        pageStart: 2,
        sourceId: 'source-01',
      },
      {
        chunkIds: ['source-049:chunk-final'],
        name: '049.pdf',
        pageEnd: 12,
        pageStart: 11,
        sourceId: 'source-049',
      },
    ]);
    expect(request.body?.sourceName).toBe('2 fonti originali: 01.pdf | 049.pdf');
    expect(request.body).toMatchObject({
      projectId: 'project-1',
      projectTitle: 'Corso',
    });
    expect(JSON.stringify(request.body)).not.toContain('PDF-DATA-MUST-NOT-BE-SENT');
  });

  test('sends retained archive identity, version, and lesson selectors without archive bytes', async () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    const archiveVersion = {
      representationHash: 'b'.repeat(64),
      sourceHash: 'a'.repeat(64),
      sourceId: 'source-archive',
    };

    render(
      <ContextAnswerPanel
        {...buildProps({
          documentSourceReferences: [
            {
              archiveSelectors: [{ kind: 'file', path: 'src/client.cpp' }],
              archiveVersion,
              chunkIds: [],
              file: {
                data: 'ARCHIVE-BYTES-MUST-NOT-BE-SENT',
                mimeType: 'application/zip',
                name: 'src.zip',
                sourceId: 'source-archive',
              },
              kind: 'archive',
              name: 'src.zip',
              sourceId: 'source-archive',
            },
          ],
          sourceKind: 'archive',
        })}
      />
    );

    const request = (await defaultChatTransportInstances[0]?.prepareSendMessagesRequest?.({
      id: 'chat-archive',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'trova ClientMap' }] }],
    })) as { body?: Record<string, unknown> };

    expect(request.body?.sourceReferences).toEqual([
      {
        archiveSelectors: [{ kind: 'file', path: 'src/client.cpp' }],
        archiveVersion,
        chunkIds: [],
        name: 'src.zip',
        pageEnd: undefined,
        pageStart: undefined,
        sourceId: 'source-archive',
      },
    ]);
    expect(JSON.stringify(request.body)).not.toContain('ARCHIVE-BYTES-MUST-NOT-BE-SENT');
  });

  test('captures request context when the chat session initializes before awaiting the snapshot', async () => {
    let preparedRequest: unknown;
    useChatMock.mockImplementation(
      ({
        transport,
      }: {
        transport: { prepareSendMessagesRequest: (args: unknown) => unknown };
      }) => {
        preparedRequest = transport.prepareSendMessagesRequest({
          id: 'chat-immediate',
          messages: [{ role: 'user', parts: [{ type: 'text', text: 'spiega meglio' }] }],
        }) as { body?: Record<string, unknown> };
        return {
          addToolOutput: addToolOutputMock,
          error: undefined,
          messages: [],
          sendMessage: sendMessageMock,
          status: 'ready',
        };
      }
    );

    render(<ContextAnswerPanel {...buildProps()} />);

    const { body: preparedBody } = (await preparedRequest) as { body?: Record<string, unknown> };
    expect(preparedBody?.selectedText).toBe('G-buffer');
    expect(preparedBody?.lessonContent).toBe('Contenuto G-buffer');
  });

  test('sends lesson context scope with context chat requests', async () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(
      <ContextAnswerPanel
        {...buildProps({
          contextScope: 'lesson',
          selectedText: 'Intera lezione: Titolo',
        })}
      />
    );

    const request = (await defaultChatTransportInstances[0]?.prepareSendMessagesRequest?.({
      id: 'chat-lesson',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'spiega tutto' }] }],
    })) as { body?: Record<string, unknown> };

    expect(request.body?.contextScope).toBe('lesson');
    expect(request.body?.selectedText).toBe('Intera lezione: Titolo');
  });

  test('renders current lesson artifact cards from tool results', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-artifacts',
          role: 'assistant',
          parts: [
            {
              type: 'tool-getCurrentLessonArtifacts',
              toolCallId: 'tool-artifacts-1',
              state: 'output-available',
              input: {},
              output: {
                artifactCount: 1,
                artifacts: [currentLessonArtifact.summary],
                renderMode: 'attachments',
                renderedArtifactCount: 1,
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(<ContextAnswerPanel {...buildProps()} />);

    expect(screen.getByText('mappa concettuale')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Apri mappa concettuale/i })).toBeInTheDocument();
  });

  test('retrieves a displayed draft and targets it for a replacement only after generation completes', async () => {
    const user = userEvent.setup();
    const revisedDraft = {
      ...replacementDraftArtifact,
      summary: {
        ...replacementDraftArtifact.summary,
        replacementOfArtifactId: generatedDraftArtifact.summary.id,
      },
    };
    const onSaveArtifactToLesson = vi.fn(async () => ({ succeeded: true }));
    const onReplaceArtifactInLesson = vi.fn();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [
        {
          id: 'assistant',
          role: 'assistant',
          parts: [
            {
              type: 'tool-generateCurrentLessonArtifact',
              toolCallId: 'edit',
              state: 'output-available',
              input: {},
              output: { artifactId: revisedDraft.summary.id },
            },
            {
              type: 'tool-getCurrentLessonArtifacts',
              toolCallId: 'lookup',
              state: 'output-available',
              input: {},
              output: { artifacts: [generatedDraftArtifact.summary], renderMode: 'metadata-only' },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    generateLessonArtifactDraftMock.mockResolvedValueOnce({
      artifactId: generatedDraftArtifact.summary.id,
      payload: generatedDraftArtifact,
      visual: generatedDraftArtifact.visual,
    });
    render(
      <ContextAnswerPanel
        {...buildProps()}
        onSaveArtifactToLesson={onSaveArtifactToLesson}
        onReplaceArtifactInLesson={onReplaceArtifactInLesson}
      />
    );
    const callTool = (toolName: string, input: Record<string, unknown>, toolCallId: string) =>
      useChatMock.mock.lastCall?.[0].onToolCall({
        toolCall: { dynamic: false, input, toolCallId, toolName },
      });

    await act(async () => {
      await callTool(
        'generateCurrentLessonArtifact',
        { mode: 'new', prompt: 'Crea uno schema.' },
        'create'
      );
    });
    await act(async () => {
      await callTool(
        'getCurrentLessonArtifacts',
        { artifactIds: [generatedDraftArtifact.summary.id] },
        'lookup'
      );
    });
    expect(addToolOutputMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        output: expect.objectContaining({ artifacts: [generatedDraftArtifact.summary] }),
      })
    );

    let resolveDraft!: (draft: unknown) => void;
    generateLessonArtifactDraftMock.mockReturnValueOnce(
      new Promise(resolve => {
        resolveDraft = resolve;
      })
    );
    let pending: Promise<void>;
    act(() => {
      pending = callTool(
        'generateCurrentLessonArtifact',
        {
          mode: 'replacement-draft',
          sourceArtifactId: generatedDraftArtifact.summary.id,
          prompt: 'Aggiorna il titolo.',
          revisionInstructions: 'Titolo rivisto',
        },
        'edit'
      );
    });
    expect(generateLessonArtifactDraftMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: 'replacement-draft',
        sourceArtifact: generatedDraftArtifact,
        sourceArtifactId: generatedDraftArtifact.summary.id,
      })
    );
    expect(addToolOutputMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: 'edit' })
    );
    await act(async () => {
      resolveDraft({
        artifactId: replacementDraftArtifact.summary.id,
        payload: revisedDraft,
        visual: replacementDraftArtifact.visual,
      });
      await pending;
    });
    expect(addToolOutputMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        toolCallId: 'edit',
        output: expect.objectContaining({
          artifactId: replacementDraftArtifact.summary.id,
          renderedArtifactCount: 1,
        }),
      })
    );
    await user.click(screen.getByRole('button', { name: /Apri mappa concettuale rivista/i }));
    await user.click(screen.getByRole('button', { name: /Sostituisci artefatto/i }));
    expect(onReplaceArtifactInLesson).not.toHaveBeenCalled();
    const updatedMessages = setMessagesMock.mock.lastCall?.[0](
      useChatMock.mock.results.at(-1)?.value.messages
    );
    expect(updatedMessages[0].parts[0].output.artifact.replacementOfArtifactId).toBeUndefined();
    expect(updatedMessages[0].parts[1].output.artifacts[0].id).toBe(revisedDraft.summary.id);
    await user.click(screen.getByRole('button', { name: /Apri mappa concettuale rivista/i }));
    await user.click(screen.getByRole('button', { name: /Salva artefatto/i }));
    expect(onSaveArtifactToLesson).toHaveBeenCalledWith(
      { lessonId: 'lesson-1', projectId: 'project-1' },
      revisedDraft.visual,
      expect.objectContaining({ artifactId: revisedDraft.summary.id })
    );
  });

  test('persists the saved root when a replacement draft is revised again', async () => {
    const user = userEvent.setup();
    const finalDraft = {
      ...replacementDraftArtifact,
      summary: {
        ...replacementDraftArtifact.summary,
        id: 'final-draft',
        title: 'Versione finale',
        replacementOfArtifactId: replacementDraftArtifact.summary.id,
      },
      visual: { ...replacementDraftArtifact.visual, id: 'final-visual', title: 'Versione finale' },
    };
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      sendMessage: sendMessageMock,
      status: 'ready',
      messages: [
        {
          id: 'assistant',
          role: 'assistant',
          parts: [
            {
              type: 'tool-generateCurrentLessonArtifact',
              toolCallId: 'first',
              state: 'output-available',
              input: {},
              output: { artifactId: replacementDraftArtifact.summary.id },
            },
            {
              type: 'tool-generateCurrentLessonArtifact',
              toolCallId: 'second',
              state: 'output-available',
              input: {},
              output: { artifactId: finalDraft.summary.id },
            },
          ],
        },
      ],
    });
    const replace = vi.fn(async () => ({ succeeded: true }));
    render(<ContextAnswerPanel {...buildProps()} onReplaceArtifactInLesson={replace} />);
    for (const [draft, sourceArtifactId, toolCallId] of [
      [replacementDraftArtifact, currentLessonArtifact.summary.id, 'first'],
      [finalDraft, replacementDraftArtifact.summary.id, 'second'],
    ] as const) {
      generateLessonArtifactDraftMock.mockResolvedValueOnce({
        artifactId: draft.summary.id,
        payload: draft,
        visual: draft.visual,
      });
      await act(async () => {
        await useChatMock.mock.lastCall?.[0].onToolCall({
          toolCall: {
            dynamic: false,
            toolName: 'generateCurrentLessonArtifact',
            toolCallId,
            input: { mode: 'replacement-draft', sourceArtifactId, prompt: 'Migliora lo schema.' },
          },
        });
      });
    }
    await user.click(screen.getByRole('button', { name: /Apri Versione finale/i }));
    await user.click(screen.getByRole('button', { name: /Sostituisci artefatto/i }));
    expect(replace).toHaveBeenCalledWith(
      { lessonId: 'lesson-1', projectId: 'project-1' },
      currentLessonArtifact.summary.id,
      finalDraft.visual
    );
  });

  test('rejects a foreign legacy visual returned by library retrieval as an edit source', async () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      sendMessage: sendMessageMock,
      status: 'ready',
      messages: [],
    });
    const baseProps = buildProps();
    render(
      <ContextAnswerPanel
        {...baseProps}
        libraryAssistantDataSource={{
          ...baseProps.libraryAssistantDataSource,
          loadProjectsById: vi.fn(async () => [crossCourseSnapshot]),
          projects: [buildTestProjectMeta({ id: 'project-2', title: 'Reti', lessonCount: 1 })],
        }}
      />
    );
    await act(async () => {
      await useChatMock.mock.lastCall?.[0].onToolCall({
        toolCall: {
          dynamic: false,
          toolName: 'getLearningArtifacts',
          toolCallId: 'foreign',
          input: { projectIds: ['project-2'], renderMode: 'attachments' },
        },
      });
    });
    await act(async () => {
      await useChatMock.mock.lastCall?.[0].onToolCall({
        toolCall: {
          dynamic: false,
          toolName: 'generateCurrentLessonArtifact',
          toolCallId: 'edit-foreign',
          input: {
            mode: 'replacement-draft',
            sourceArtifactId: crossCourseArtifact.summary.id,
            prompt: 'Modifica il titolo.',
          },
        },
      });
    });
    expect(generateLessonArtifactDraftMock).not.toHaveBeenCalled();
    expect(addToolOutputMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        toolCallId: 'edit-foreign',
        output: expect.objectContaining({ artifact: null }),
      })
    );
  });

  test('saves the revised temporary visual through an already pending note confirmation', async () => {
    const user = userEvent.setup();
    const revisedDraft = {
      ...replacementDraftArtifact,
      summary: {
        ...replacementDraftArtifact.summary,
        replacementOfArtifactId: generatedDraftArtifact.summary.id,
      },
    };
    const initialMessages = [
      {
        id: 'assistant',
        role: 'assistant',
        parts: [
          {
            type: 'tool-generateCurrentLessonArtifact',
            toolCallId: 'new',
            state: 'output-available',
            input: {},
            output: { artifactId: generatedDraftArtifact.summary.id },
          },
          {
            type: 'tool-requestAddToNotes',
            toolCallId: 'save',
            state: 'input-available',
            input: {
              artifactIds: [generatedDraftArtifact.summary.id],
              noteDraft: 'Lo schema chiarisce il G-buffer.',
              rationale: 'Conserva lo schema.',
              selectedTextDraft: 'G-buffer',
            },
          },
          {
            type: 'tool-generateCurrentLessonArtifact',
            toolCallId: 'edit',
            state: 'output-available',
            input: {},
            output: { artifactId: revisedDraft.summary.id },
          },
        ],
      },
    ] as UIMessage[];
    useChatMock.mockImplementation(() => {
      const [messages, setMessages] = useState(initialMessages);
      return {
        addToolOutput: addToolOutputMock,
        sendMessage: sendMessageMock,
        status: 'ready',
        messages,
        setMessages,
      };
    });
    const save = vi.fn(async () => ({ saved: true, annotationId: 'saved-note', merged: false }));
    render(<ContextAnswerPanel {...buildProps()} onSaveConversationNote={save} />);
    for (const [draft, mode, toolCallId] of [
      [generatedDraftArtifact, 'new', 'new'],
      [revisedDraft, 'replacement-draft', 'edit'],
    ] as const) {
      generateLessonArtifactDraftMock.mockResolvedValueOnce({
        artifactId: draft.summary.id,
        payload: draft,
        visual: draft.visual,
      });
      await act(async () => {
        await useChatMock.mock.lastCall?.[0].onToolCall({
          toolCall: {
            dynamic: false,
            toolName: 'generateCurrentLessonArtifact',
            toolCallId,
            input: {
              mode,
              sourceArtifactId: generatedDraftArtifact.summary.id,
              prompt: 'Migliora lo schema.',
            },
          },
        });
      });
    }
    await user.click(screen.getByRole('button', { name: /Apri mappa concettuale rivista/i }));
    await user.click(screen.getByRole('button', { name: /Sostituisci artefatto/i }));
    await user.click(screen.getByRole('button', { name: 'Aggiungi alle note' }));
    expect(save).toHaveBeenCalledWith(
      { lessonId: 'lesson-1', projectId: 'project-1' },
      expect.objectContaining({ generatedVisuals: [revisedDraft.visual] })
    );
  });

  test.each([
    'artifact',
    'note',
  ])('waits for a pending %s save before persisting replacement approval', async saveKind => {
    const user = userEvent.setup();
    let finishSave!: (result: {
      succeeded: true;
      saved: true;
      annotationId: string;
      merged: false;
    }) => void;
    const saveRequest = new Promise<{
      succeeded: true;
      saved: true;
      annotationId: string;
      merged: false;
    }>(resolve => {
      finishSave = resolve;
    });
    const revisedDraft = {
      ...replacementDraftArtifact,
      summary: {
        ...replacementDraftArtifact.summary,
        replacementOfArtifactId: generatedDraftArtifact.summary.id,
      },
    };
    const parts = [
      {
        type: 'tool-generateCurrentLessonArtifact',
        toolCallId: 'new',
        state: 'output-available',
        input: {},
        output: { artifactId: generatedDraftArtifact.summary.id },
      },
      {
        type: 'tool-generateCurrentLessonArtifact',
        toolCallId: 'edit',
        state: 'output-available',
        input: {},
        output: { artifactId: revisedDraft.summary.id },
      },
      ...(saveKind !== 'artifact'
        ? [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'save',
              state: 'input-available',
              input: {
                artifactIds: [generatedDraftArtifact.summary.id],
                noteDraft: 'Lo schema chiarisce il G-buffer.',
                rationale: 'Conserva lo schema.',
                selectedTextDraft: 'G-buffer',
              },
            },
          ]
        : []),
    ];
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      sendMessage: sendMessageMock,
      status: 'ready',
      messages: [{ id: 'assistant', role: 'assistant', parts }],
    });
    const saveNote = vi.fn().mockImplementation(() => saveRequest);
    const replace = vi.fn(async () => ({ succeeded: true }));
    render(
      <ContextAnswerPanel
        {...buildProps()}
        onSaveArtifactToLesson={() => saveRequest}
        onSaveConversationNote={saveNote}
        onReplaceArtifactInLesson={replace}
      />
    );
    const generate = async (
      draft: Extract<LearningArtifactRenderPayload, { visual: unknown }>,
      mode: string,
      toolCallId: string
    ) => {
      generateLessonArtifactDraftMock.mockResolvedValueOnce({
        artifactId: draft.summary.id,
        payload: draft,
        visual: draft.visual,
      });
      await act(async () => {
        await useChatMock.mock.lastCall?.[0].onToolCall({
          toolCall: {
            dynamic: false,
            toolName: 'generateCurrentLessonArtifact',
            toolCallId,
            input: {
              mode,
              sourceArtifactId: generatedDraftArtifact.summary.id,
              prompt: 'Migliora lo schema.',
            },
          },
        });
      });
    };
    await generate(generatedDraftArtifact, 'new', 'new');
    if (saveKind === 'artifact') {
      await user.click(screen.getByRole('button', { name: /Apri schema nuovo/i }));
      await user.click(screen.getByRole('button', { name: /Salva artefatto/i }));
      await user.click(screen.getByRole('button', { name: 'Chiudi anteprima artefatto' }));
    } else {
      await user.click(screen.getByRole('button', { name: 'Aggiungi alle note' }));
    }
    await generate(revisedDraft, 'replacement-draft', 'edit');
    await user.click(screen.getByRole('button', { name: /Apri mappa concettuale rivista/i }));
    await user.click(screen.getByRole('button', { name: /Sostituisci artefatto/i }));
    expect(replace).not.toHaveBeenCalled();
    await act(async () => {
      finishSave({ succeeded: true, saved: true, annotationId: 'saved-note', merged: false });
    });
    expect(replace).toHaveBeenCalledWith(
      { lessonId: 'lesson-1', projectId: 'project-1' },
      generatedDraftArtifact.summary.id,
      revisedDraft.visual
    );
  });

  test('keeps a saved replacement visible and exposes its persisted identity for the next edit', async () => {
    const user = userEvent.setup();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      sendMessage: sendMessageMock,
      status: 'ready',
      messages: [
        {
          id: 'assistant',
          role: 'assistant',
          parts: [
            {
              type: 'tool-generateCurrentLessonArtifact',
              toolCallId: 'edit-saved',
              state: 'output-available',
              input: {},
              output: { artifactId: replacementDraftArtifact.summary.id },
            },
            {
              type: 'tool-getCurrentLessonArtifacts',
              toolCallId: 'retrieve-draft',
              state: 'output-available',
              input: {},
              output: {
                artifacts: [replacementDraftArtifact.summary],
                renderMode: 'metadata-only',
              },
            },
          ],
        },
      ],
    });
    generateLessonArtifactDraftMock.mockResolvedValueOnce({
      artifactId: replacementDraftArtifact.summary.id,
      payload: replacementDraftArtifact,
      visual: replacementDraftArtifact.visual,
    });
    const onReplaceArtifactInLesson = vi.fn(async () => ({ succeeded: true }));
    render(
      <ContextAnswerPanel {...buildProps()} onReplaceArtifactInLesson={onReplaceArtifactInLesson} />
    );
    await act(async () => {
      await useChatMock.mock.lastCall?.[0].onToolCall({
        toolCall: {
          dynamic: false,
          toolCallId: 'edit-saved',
          toolName: 'generateCurrentLessonArtifact',
          input: {
            mode: 'replacement-draft',
            sourceArtifactId: currentLessonArtifact.summary.id,
            prompt: 'Aggiorna il titolo.',
          },
        },
      });
    });
    await user.click(screen.getByRole('button', { name: /Apri mappa concettuale rivista/i }));
    await user.click(screen.getByRole('button', { name: /Sostituisci artefatto/i }));
    expect(onReplaceArtifactInLesson).toHaveBeenCalledWith(
      { lessonId: 'lesson-1', projectId: 'project-1' },
      currentLessonArtifact.summary.id,
      replacementDraftArtifact.visual
    );
    expect(
      screen.getByRole('button', { name: /Apri mappa concettuale rivista/i })
    ).toBeInTheDocument();
    const conversation = useChatMock.mock.results.at(-1)?.value.messages;
    const updatedMessages = setMessagesMock.mock.lastCall?.[0](conversation);
    const updatedOutput = updatedMessages[0].parts[0].output;
    expect(updatedOutput.artifactId).toBe(currentLessonArtifact.summary.id);
    expect(updatedOutput.artifact.id).toBe(currentLessonArtifact.summary.id);
    expect(updatedMessages[0].parts[1].output.artifacts[0].id).toBe(
      currentLessonArtifact.summary.id
    );
    await user.click(screen.getByRole('button', { name: /Apri mappa concettuale rivista/i }));
    expect(screen.queryByRole('button', { name: /Salva artefatto/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Rigenera artefatto/i })).toBeInTheDocument();
    await act(async () => {
      await useChatMock.mock.lastCall?.[0].onToolCall({
        toolCall: {
          dynamic: false,
          toolCallId: 'edit-again',
          toolName: 'generateCurrentLessonArtifact',
          input: {
            mode: 'replacement-draft',
            sourceArtifactId: updatedOutput.artifactId,
            prompt: 'Aggiungi un esempio.',
          },
        },
      });
    });
    expect(generateLessonArtifactDraftMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceArtifactId: currentLessonArtifact.summary.id,
        sourceArtifact: expect.objectContaining({
          visual: { ...replacementDraftArtifact.visual, id: currentLessonArtifact.visual.id },
        }),
      })
    );
  });

  test.each([
    { mode: 'replacement-draft', prompt: 'Aggiorna il titolo.' },
    { mode: 'replacement-draft', sourceArtifactId: 'missing', prompt: 'Aggiorna il titolo.' },
    { mode: 'invalid', prompt: 'Aggiorna il titolo.' },
    { prompt: 42 },
  ])('does not create a draft for invalid input or an unresolved revision: %j', async input => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    render(<ContextAnswerPanel {...buildProps()} />);
    await act(async () => {
      await useChatMock.mock.lastCall?.[0].onToolCall({
        toolCall: {
          dynamic: false,
          input,
          toolCallId: 'edit',
          toolName: 'generateCurrentLessonArtifact',
        },
      });
    });
    expect(generateLessonArtifactDraftMock).not.toHaveBeenCalled();
    expect(addToolOutputMock).toHaveBeenCalledWith(
      expect.objectContaining({ output: expect.objectContaining({ artifact: null }) })
    );
  });

  test('keeps current-lesson artifact tools bound to the retained answer origin', async () => {
    let onToolCall:
      | ((args: {
          toolCall: {
            dynamic: false;
            input: Record<string, never>;
            toolCallId: string;
            toolName: 'getCurrentLessonArtifacts';
          };
        }) => Promise<void>)
      | undefined;
    useChatMock.mockImplementation(options => {
      onToolCall = options.onToolCall;
      return {
        addToolOutput: addToolOutputMock,
        error: undefined,
        messages: [],
        sendMessage: sendMessageMock,
        status: 'ready',
      };
    });
    const props = buildProps({ id: 'context-retained-origin-artifacts' });
    const { rerender } = render(<ContextAnswerPanel {...props} />);

    rerender(
      <ContextAnswerPanel {...props} currentLessonArtifactPayloads={[otherLessonPdfArtifact]} />
    );
    await act(async () => {
      await onToolCall?.({
        toolCall: {
          dynamic: false,
          input: {},
          toolCallId: 'tool-origin-artifacts',
          toolName: 'getCurrentLessonArtifacts',
        },
      });
    });

    expect(addToolOutputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        output: expect.objectContaining({
          artifacts: [currentLessonArtifact.summary],
        }),
      })
    );
  });

  test('includes a newly saved artifact in later origin-lesson tool results', async () => {
    const user = userEvent.setup();
    let onToolCall:
      | ((args: {
          toolCall: {
            dynamic: false;
            input: Record<string, unknown>;
            toolCallId: string;
            toolName: 'generateCurrentLessonArtifact' | 'getCurrentLessonArtifacts';
          };
        }) => Promise<void>)
      | undefined;
    generateLessonArtifactDraftMock.mockResolvedValue({
      artifactId: generatedDraftArtifact.summary.id,
      payload: generatedDraftArtifact,
      visual: generatedDraftArtifact.visual,
    });
    useChatMock.mockImplementation(options => {
      onToolCall = options.onToolCall;
      return {
        addToolOutput: addToolOutputMock,
        error: undefined,
        messages: [
          {
            id: 'assistant-generated-artifact',
            role: 'assistant',
            parts: [
              {
                type: 'tool-generateCurrentLessonArtifact',
                toolCallId: 'tool-generate-artifact',
                state: 'output-available',
                input: { mode: 'new', prompt: 'Crea uno schema.' },
                output: {
                  artifact: generatedDraftArtifact.summary,
                  artifactId: generatedDraftArtifact.summary.id,
                  renderedArtifactCount: 1,
                },
              },
            ],
          },
        ],
        sendMessage: sendMessageMock,
        status: 'ready',
      };
    });
    const onSaveArtifactToLesson = vi.fn(async () => ({ succeeded: true }));
    render(
      <ContextAnswerPanel
        {...buildProps({ id: 'context-saved-origin-artifact', playbackContext: playbackQuestion })}
        onSaveArtifactToLesson={onSaveArtifactToLesson}
        onReplaceArtifactInLesson={async () => ({ succeeded: true })}
      />
    );

    await act(async () => {
      await onToolCall?.({
        toolCall: {
          dynamic: false,
          input: { mode: 'new', prompt: 'Crea uno schema.' },
          toolCallId: 'tool-generate-artifact',
          toolName: 'generateCurrentLessonArtifact',
        },
      });
    });
    await user.click(await screen.findByRole('button', { name: /Apri schema nuovo/i }));
    await user.click(screen.getByRole('button', { name: /Salva artefatto nella lezione/i }));

    addToolOutputMock.mockClear();
    await act(async () => {
      await onToolCall?.({
        toolCall: {
          dynamic: false,
          input: {},
          toolCallId: 'tool-saved-origin-artifacts',
          toolName: 'getCurrentLessonArtifacts',
        },
      });
    });

    expect(addToolOutputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: 'tool-saved-origin-artifacts',
        output: expect.objectContaining({
          artifacts: [currentLessonArtifact.summary, generatedDraftArtifact.summary],
        }),
      })
    );

    generateLessonArtifactDraftMock.mockResolvedValueOnce({
      artifactId: replacementDraftArtifact.summary.id,
      payload: {
        ...replacementDraftArtifact,
        summary: {
          ...replacementDraftArtifact.summary,
          replacementOfArtifactId: generatedDraftArtifact.summary.id,
        },
      },
      visual: replacementDraftArtifact.visual,
    });
    await user.click(screen.getByRole('button', { name: /Apri schema nuovo/i }));
    await user.click(screen.getByRole('button', { name: /Rigenera artefatto/i }));
    await user.type(screen.getByLabelText(/Istruzioni rigenerazione/i), 'Aggiorna il titolo.');
    await user.click(screen.getByRole('button', { name: /Conferma rigenerazione/i }));
    expect(generateLessonArtifactDraftMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        playbackContext: playbackQuestion,
        mode: 'replacement-draft',
        sourceArtifact: expect.objectContaining({
          visual: generatedDraftArtifact.visual,
          summary: expect.objectContaining({ id: generatedDraftArtifact.summary.id }),
        }),
        userRequest: 'spiega meglio',
        revisionInstructions: 'Aggiorna il titolo.',
      })
    );
    await user.click(
      await screen.findByRole('button', { name: /Apri mappa concettuale rivista/i })
    );
    await user.click(screen.getByRole('button', { name: /Sostituisci artefatto/i }));
    await user.click(
      await screen.findByRole('button', { name: /Apri mappa concettuale rivista/i })
    );
    expect(
      screen.queryByRole('button', { name: /Salva artefatto nella lezione/i })
    ).not.toBeInTheDocument();
    expect(onSaveArtifactToLesson).toHaveBeenCalledOnce();
  });

  test('renders cross-course artifact attachments returned by the shared library executor', async () => {
    const user = userEvent.setup();
    const onSaveConversationNote = vi.fn(async () => ({
      annotationId: 'annotation-cross-course',
      merged: false,
      saved: true,
    }));
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    const baseProps = buildProps({ id: 'context-library-artifacts' });
    const props = {
      ...baseProps,
      libraryAssistantDataSource: {
        ...baseProps.libraryAssistantDataSource,
        loadProjectsById: vi.fn(async () => [crossCourseSnapshot]),
        projects: [
          buildTestProjectMeta({
            id: 'project-2',
            title: 'Reti',
            lessonCount: 1,
          }),
        ],
      },
      onSaveConversationNote,
    };

    const { rerender } = render(<ContextAnswerPanel {...props} />);
    const chatOptions = useChatMock.mock.calls.at(-1)?.[0] as {
      onToolCall: (args: {
        toolCall: {
          dynamic: false;
          input: { projectIds: string[]; renderMode: 'attachments' };
          toolCallId: string;
          toolName: 'getLearningArtifacts';
        };
      }) => Promise<void>;
    };
    await act(async () => {
      await chatOptions.onToolCall({
        toolCall: {
          dynamic: false,
          input: { projectIds: ['project-2'], renderMode: 'attachments' },
          toolCallId: 'tool-library-artifacts-1',
          toolName: 'getLearningArtifacts',
        },
      });
    });

    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-library-artifacts',
          role: 'assistant',
          parts: [
            {
              type: 'tool-getLearningArtifacts',
              toolCallId: 'tool-library-artifacts-1',
              state: 'output-available',
              input: { projectIds: ['project-2'], renderMode: 'attachments' },
              output: {
                artifactCount: 1,
                artifacts: [crossCourseArtifact.summary],
                renderMode: 'attachments',
                renderedArtifactCount: 1,
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    rerender(<ContextAnswerPanel {...props} />);

    expect(screen.getByText('diagramma di routing')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Apri diagramma di routing/i }));
    expect(screen.queryByRole('button', { name: 'Rigenera artefatto' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Scarta artefatto' })).not.toBeInTheDocument();
    expect(screen.queryByText('mappa concettuale')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Chiudi anteprima artefatto' }));
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-library-artifacts',
          role: 'assistant',
          parts: [
            {
              type: 'tool-getLearningArtifacts',
              toolCallId: 'tool-library-artifacts-1',
              state: 'output-available',
              input: { projectIds: ['project-2'], renderMode: 'attachments' },
              output: {
                artifactCount: 1,
                artifacts: [crossCourseArtifact.summary],
                renderMode: 'attachments',
                renderedArtifactCount: 1,
              },
            },
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'tool-save-library-artifact',
              state: 'input-available',
              input: {
                artifactIds: [crossCourseArtifact.summary.id],
                noteDraft: 'Confronta il diagramma recuperato.',
                rationale: 'Il confronto chiarisce la lezione corrente.',
                selectedTextDraft: 'G-buffer',
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    rerender(<ContextAnswerPanel {...props} />);
    await user.click(screen.getByRole('button', { name: 'Aggiungi alle note' }));

    expect(onSaveConversationNote).toHaveBeenCalledWith(
      { lessonId: 'lesson-1', projectId: 'project-1' },
      expect.objectContaining({
        generatedVisuals: [crossCourseArtifact.visual],
      })
    );

    addToolOutputMock.mockClear();
    const currentLessonOptions = useChatMock.mock.calls.at(-1)?.[0] as {
      onToolCall: (args: {
        toolCall: {
          dynamic: false;
          input: Record<string, never>;
          toolCallId: string;
          toolName: 'getCurrentLessonArtifacts';
        };
      }) => Promise<void>;
    };
    await act(async () => {
      await currentLessonOptions.onToolCall({
        toolCall: {
          dynamic: false,
          input: {},
          toolCallId: 'tool-note-saved-origin-artifacts',
          toolName: 'getCurrentLessonArtifacts',
        },
      });
    });
    expect(addToolOutputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: 'tool-note-saved-origin-artifacts',
        output: expect.objectContaining({
          artifacts: [
            currentLessonArtifact.summary,
            expect.objectContaining({
              id: 'project-1:lesson-1:generated-visual:visual-foreign',
              lessonId: 'lesson-1',
              projectId: 'project-1',
              title: crossCourseArtifact.summary.title,
            }),
          ],
        }),
      })
    );
  });

  test('saves a note when an optional artifact payload is no longer available', async () => {
    const user = userEvent.setup();
    const onSaveConversationNote = vi.fn(async () => ({
      annotationId: 'annotation-without-artifact',
      merged: false,
      saved: true,
    }));
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-missing-artifact',
          role: 'assistant',
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'tool-save-missing-artifact',
              state: 'input-available',
              input: {
                artifactIds: ['artifact-no-longer-loaded'],
                noteDraft: 'Conserva il confronto testuale.',
                rationale: 'La nota resta utile anche senza allegato.',
                selectedTextDraft: 'G-buffer',
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(
      <ContextAnswerPanel
        {...buildProps({ id: 'context-missing-artifact' })}
        onSaveConversationNote={onSaveConversationNote}
      />
    );
    await user.click(screen.getByRole('button', { name: 'Aggiungi alle note' }));

    expect(onSaveConversationNote).toHaveBeenCalledTimes(1);
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'requestAddToNotes',
      toolCallId: 'tool-save-missing-artifact',
      output: expect.objectContaining({ status: 'saved' }),
    });
  });

  test('rejects a retrieved artifact whose metadata-only result has no payload', async () => {
    const user = userEvent.setup();
    const onSaveConversationNote = vi.fn();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-metadata-artifact',
          role: 'assistant',
          parts: [
            {
              type: 'tool-getLearningArtifacts',
              toolCallId: 'tool-metadata-artifacts',
              state: 'output-available',
              input: { projectIds: ['project-2'] },
              output: {
                artifactCount: 1,
                artifacts: [crossCourseArtifact.summary],
                renderMode: 'metadata-only',
                renderedArtifactCount: 0,
              },
            },
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'tool-save-metadata-artifact',
              state: 'input-available',
              input: {
                artifactIds: [crossCourseArtifact.summary.id],
                noteDraft: 'Conserva il riferimento al diagramma.',
                rationale: 'Il diagramma supporta il confronto.',
                selectedTextDraft: 'G-buffer',
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(
      <ContextAnswerPanel
        {...buildProps({ id: 'context-metadata-artifact' })}
        onSaveConversationNote={onSaveConversationNote}
      />
    );
    await user.click(screen.getByRole('button', { name: 'Aggiungi alle note' }));

    expect(onSaveConversationNote).not.toHaveBeenCalled();
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'requestAddToNotes',
      toolCallId: 'tool-save-metadata-artifact',
      output: expect.objectContaining({ status: 'save_error' }),
    });
  });

  test('rejects a PDF artifact retrieved from another lesson in the current course', async () => {
    const user = userEvent.setup();
    const onSaveConversationNote = vi.fn();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-other-lesson-pdf',
          role: 'assistant',
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'tool-save-other-lesson-pdf',
              state: 'input-available',
              input: {
                artifactIds: [otherLessonPdfArtifact.summary.id],
                noteDraft: 'Nota con immagine di un’altra lezione.',
                rationale: 'Confronto visivo.',
                selectedTextDraft: 'G-buffer',
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(
      <ContextAnswerPanel
        {...buildProps({ id: 'context-other-lesson-pdf' })}
        currentLessonArtifactPayloads={[currentLessonArtifact, otherLessonPdfArtifact]}
        onSaveConversationNote={onSaveConversationNote}
      />
    );
    await user.click(screen.getByRole('button', { name: 'Aggiungi alle note' }));

    expect(onSaveConversationNote).not.toHaveBeenCalled();
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'requestAddToNotes',
      toolCallId: 'tool-save-other-lesson-pdf',
      output: expect.objectContaining({ status: 'save_error' }),
    });
  });

  test('returns a stable tool error when library retrieval rejects', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    const props = buildProps({ id: 'context-library-error' });
    props.libraryAssistantDataSource.loadProjectsById = vi.fn(async () => {
      throw new Error('storage unavailable');
    });

    render(<ContextAnswerPanel {...props} />);

    const chatOptions = useChatMock.mock.calls.at(-1)?.[0] as {
      onToolCall: (args: {
        toolCall: {
          dynamic: false;
          input: Record<string, never>;
          toolCallId: string;
          toolName: string;
        };
      }) => Promise<void>;
    };
    await act(async () => {
      await chatOptions.onToolCall({
        toolCall: {
          dynamic: false,
          input: {},
          toolCallId: 'tool-library-error-1',
          toolName: 'getProjectOverviews',
        },
      });
    });

    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'getProjectOverviews',
      toolCallId: 'tool-library-error-1',
      state: 'output-error',
      errorText: 'Non sono riuscito a recuperare i dati della libreria.',
    });
    consoleErrorSpy.mockRestore();
  });

  test('rejects an unanchorable note proposal before showing an approval request', async () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    render(<ContextAnswerPanel {...buildProps()} />);

    const chatOptions = useChatMock.mock.calls.at(-1)?.[0] as {
      onToolCall: (args: {
        toolCall: {
          dynamic: false;
          input: {
            noteDraft: string;
            rationale: string;
            selectedTextDraft: string;
          };
          toolCallId: string;
          toolName: string;
        };
      }) => Promise<void>;
    };
    await act(async () => {
      await chatOptions.onToolCall({
        toolCall: {
          dynamic: false,
          input: {
            noteDraft: 'Nota su un artefatto.',
            rationale: 'Il testo compare nel viewer.',
            selectedTextDraft: 'Testo presente solo nell artefatto',
          },
          toolCallId: 'tool-unanchorable-note',
          toolName: 'requestAddToNotes',
        },
      });
    });

    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'requestAddToNotes',
      toolCallId: 'tool-unanchorable-note',
      output: {
        status: 'validation_error',
        code: 'unknown_passage',
        recovery: 'choose_passage',
        availablePassageIds: expect.any(Array),
      },
    });
    expect(reportNoteEventMock).toHaveBeenCalledWith(
      'tool-unanchorable-note',
      expect.objectContaining({
        phase: 'proposal',
        outcome: 'validation_error',
        code: 'unknown_passage',
        candidateOutcomes: [],
      })
    );
  });

  test('catalog drift after choose_passage becomes refresh_context before dispatch', async () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    const props = buildProps({
      initialQuestion: '',
      contextScope: 'lesson',
      selectedText: '',
      lessonContent: 'Prima frase.',
    });
    const view = render(<ContextAnswerPanel {...props} />);
    const prepare = defaultChatTransportInstances[0].prepareSendMessagesRequest;
    if (!prepare) throw new Error('Missing request preparation');
    const initial = (await prepare({ id: 'drift', messages: [] })) as {
      body: { noteCatalog: { snapshotId: string } };
    };
    const messages = [
      { id: 'user', role: 'user', parts: [{ type: 'text', text: 'Una nota.' }] },
      {
        id: 'assistant',
        role: 'assistant',
        parts: [
          {
            type: 'tool-requestAddToNotes',
            toolCallId: 'invalid',
            state: 'output-available',
            input: { passageId: 'invented', noteDraft: 'Bozza.', rationale: 'Motivo.' },
            output: {
              status: 'validation_error',
              code: 'unknown_passage',
              recovery: 'choose_passage',
              availablePassageIds: ['p0'],
            },
          },
        ],
      },
    ] as UIMessage[];
    lastAssistantMessageIsCompleteWithToolCallsMock.mockReturnValue(true);
    const options = useChatMock.mock.calls.at(-1)?.[0] as {
      sendAutomaticallyWhen: (input: { messages: UIMessage[] }) => boolean;
    };
    expect(options.sendAutomaticallyWhen({ messages })).toBe(true);
    view.rerender(
      <ContextAnswerPanel
        {...props}
        contextAnswer={{ ...props.contextAnswer, lessonContent: 'Frase diversa.' }}
      />
    );
    const request = (await prepare({ id: 'drift', messages })) as {
      body: { noteCatalog: { snapshotId: string }; messages: UIMessage[] };
    };
    expect(request.body.noteCatalog.snapshotId).not.toBe(initial.body.noteCatalog.snapshotId);
    expect(request.body.messages.flatMap(message => message.parts)).toContainEqual(
      expect.objectContaining({
        toolCallId: 'invalid',
        output: {
          status: 'validation_error',
          code: 'stale_context',
          recovery: 'refresh_context',
          availablePassageIds: [],
        },
      })
    );
    expect(messages[1].parts[0]).toMatchObject({ output: { recovery: 'choose_passage' } });
    expect(reportNoteEventMock).toHaveBeenCalledWith(
      'invalid',
      expect.objectContaining({ phase: 'correction', recovery: 'refresh_context' })
    );
  });

  test.each([
    [
      'validation_error',
      { code: 'target_not_annotatable', recovery: 'choose_passage' },
      /collegare la nota/,
    ],
    [
      'validation_error',
      { code: 'invalid_input', recovery: 'rebuild_input' },
      /proposta di nota non è completa/,
    ],
    ['save_error', { code: 'save_failed', mode: 'new' }, /Non sono riuscito a salvare la nota/],
    ['cancelled', {}, /Annullato/],
  ])('renders an honest %s note state without a declined status', (status, fields, message) => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [
        {
          id: 'failed-note',
          role: 'assistant',
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'failed-note',
              state: 'output-available',
              input: {
                noteDraft: 'Draft kept for the learner.',
                rationale: 'Useful.',
                selectedTextDraft: 'Missing.',
              },
              output: { status, ...fields },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    render(<ContextAnswerPanel {...buildProps()} />);
    expect(screen.getByText(message as RegExp)).toBeInTheDocument();
    expect(screen.getByText('Draft kept for the learner.')).toBeInTheDocument();
    expect(screen.queryByText(/Richiesta rifiutata/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Aggiungi alle note' })).not.toBeInTheDocument();
    expect(chatTextComposerProps.at(-1)?.disabled).toBe(false);
  });

  test.each([
    { noteDraft: 'Bozza incompleta.' },
    { noteDraft: 'Bozza incompleta.', passageId: 'p0', artifactIds: [1] },
  ])('retains and reuses draft text independently of malformed proposal fields: %j', async input => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [
        {
          id: 'malformed',
          role: 'assistant',
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'malformed',
              state: 'output-available',
              input,
              output: {
                status: 'validation_error',
                code: 'invalid_input',
                recovery: 'rebuild_input',
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    render(<ContextAnswerPanel {...buildProps()} />);
    expect(screen.getByText(input.noteDraft)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Riprendi bozza' }));
    expect(chatTextComposerProps.at(-1)?.value).toBe(input.noteDraft);
    expect(chatTextComposerProps.at(-1)?.disabled).toBe(false);
  });

  test('reuse appends to and submits the visible controlled playback composer', async () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      sendMessage: sendMessageMock,
      status: 'ready',
      messages: [
        {
          id: 'failed',
          role: 'assistant',
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'failed',
              state: 'output-available',
              input: { noteDraft: 'Bozza recuperata.' },
              output: {
                status: 'validation_error',
                code: 'invalid_input',
                recovery: 'rebuild_input',
              },
            },
          ],
        },
      ],
    });
    const portal = document.createElement('div');
    document.body.append(portal);
    const user = userEvent.setup();
    function PlaybackComposer() {
      const [draft, setDraft] = useState('Testo preparato.');
      return (
        <ContextAnswerPanel
          {...buildProps()}
          docked
          composerPortal={portal}
          onReuseDraft={text => setDraft(current => `${current} ${text}`)}
          renderComposer={(send, disabled) => (
            <>
              <input
                aria-label="Composer visibile"
                data-context-menu-target="input"
                value={draft}
                onChange={event => setDraft(event.target.value)}
              />
              <button type="button" disabled={disabled} onClick={() => send(draft)}>
                Invia bozza
              </button>
            </>
          )}
        />
      );
    }
    const view = render(<PlaybackComposer />);
    try {
      await user.click(screen.getByRole('button', { name: 'Riprendi bozza' }));
      expect(screen.getByRole('textbox')).toHaveValue('Testo preparato. Bozza recuperata.');
      expect(screen.getByRole('textbox')).toHaveFocus();
      await user.click(screen.getByRole('button', { name: 'Invia bozza' }));
      expect(sendMessageMock).toHaveBeenCalledWith({ text: 'Testo preparato. Bozza recuperata.' });
    } finally {
      view.unmount();
      portal.remove();
    }
  });

  test('only an explicit learner decline emits the declined result', async () => {
    const user = userEvent.setup();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [
        {
          id: 'note',
          role: 'assistant',
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'note',
              state: 'input-available',
              input: {
                noteDraft: 'Useful note.',
                rationale: 'Clarifies the passage.',
                selectedTextDraft: 'Contenuto',
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    render(<ContextAnswerPanel {...buildProps()} />);
    await user.click(screen.getByRole('button', { name: 'No grazie' }));
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'requestAddToNotes',
      toolCallId: 'note',
      output: { status: 'declined' },
    });
    expect(reportNoteEventMock).toHaveBeenCalledWith(
      'note',
      expect.objectContaining({ phase: 'decision', outcome: 'declined' })
    );
  });

  test('a note arriving after Stop settles as cancelled, not declined', async () => {
    const user = userEvent.setup();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'streaming',
      stop: stopMock,
    });
    render(<ContextAnswerPanel {...buildProps()} />);
    await user.click(screen.getByRole('button', { name: /^(Cancel|Annulla)$/i }));
    await act(async () =>
      useChatMock.mock.lastCall?.[0].onToolCall({
        toolCall: {
          dynamic: false,
          toolName: 'requestAddToNotes',
          toolCallId: 'late-note',
          input: { noteDraft: 'Draft.', rationale: 'Useful.', selectedTextDraft: 'Contenuto' },
        },
      })
    );
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'requestAddToNotes',
      toolCallId: 'late-note',
      output: { status: 'cancelled' },
    });
    expect(reportNoteEventMock).toHaveBeenCalledWith(
      'late-note',
      expect.objectContaining({ phase: 'cancel', outcome: 'cancelled' })
    );
  });

  test('shows that an approved note is being saved until the save settles', async () => {
    const lessonContent = 'La memoria di lavoro è una scrivania piccola. Contiene poche cose.';
    const input = {
      noteDraft: 'Poche cose alla volta.',
      rationale: 'Conserva il chiarimento.',
      selectedTextDraft: 'La memoria di lavoro è una scrivania piccola.',
    };
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-note',
          role: 'assistant',
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'note',
              state: 'input-available',
              input,
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    let finishSave!: (result: { saved: boolean; merged: boolean; annotationId: string }) => void;
    const save = vi.fn<WorkspaceReaderOverlaysModel['onSaveConversationNote']>(
      () =>
        new Promise(resolve => {
          finishSave = resolve;
        })
    );
    const props = buildProps({
      selectedText: input.selectedTextDraft,
      selectedTextStart: 0,
      lessonContent,
      contextScope: 'selection',
    });
    const view = render(<ContextAnswerPanel {...props} onSaveConversationNote={save} />);
    view.rerender(
      <ContextAnswerPanel
        {...props}
        contextAnswer={{
          ...props.contextAnswer,
          attachedAnnotationNote: 'Concurrent note',
          attachedAnnotationId: 'replacement',
        }}
        onSaveConversationNote={save}
      />
    );
    expect(screen.getByText('Vuoi aggiungerlo alle note?')).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Aggiungi alle note' });
    act(() => {
      fireEvent.click(approve);
      fireEvent.click(approve);
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Salvataggio…')).toBeInTheDocument();
    await act(async () => finishSave({ saved: true, merged: false, annotationId: 'note' }));
    expect(screen.queryByText('Salvataggio…')).not.toBeInTheDocument();
  });

  test('converts an exact historical player proposal and saves the same passage once', async () => {
    const user = userEvent.setup();
    // First passage of the local lesson "La mente ha una scrivania piccola".
    const source = [
      {
        type: 'markdown' as const,
        markdown:
          'Una consegna non incontra una mente astratta: incontra una persona con conoscenze, abitudini, energie, distrazioni e strategie diverse, dentro un ambiente concreto. Per questo la stessa persona può riuscire in un compito breve e ben strutturato e bloccarsi davanti a una richiesta lunga, ambigua o ricca di passaggi interdipendenti. La prestazione dipende dall’incontro tra caratteristiche della persona e caratteristiche del compito.',
      },
    ];
    const lessonContent = deriveLegacyLessonContent(source);
    const selector = playbackSentenceSelector(segmentLessonPlayback(source)[0], 0, 12, source);
    if (!selector) throw new Error('Expected a source passage selector');
    const anchor = {
      selectedText: selector.exact,
      selectedTextStart: selector.selectionStart,
      contextBefore: selector.prefix,
      contextAfter: selector.suffix,
    };
    const input = {
      noteDraft: 'La struttura della consegna influisce sulle risorse disponibili.',
      rationale: 'Conserva il chiarimento.',
      selectedTextDraft: anchor.selectedText,
    };
    const toolCallId = 'player-note';
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-player-note',
          role: 'assistant',
          parts: [{ type: 'tool-requestAddToNotes', toolCallId, state: 'input-available', input }],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    const save = vi.fn<WorkspaceReaderOverlaysModel['onSaveConversationNote']>(
      async (_target, candidate) => ({
        saved: resolveExactAnnotationTarget(lessonContent, candidate.exactTarget).length > 0,
        merged: false,
        annotationId: 'player-annotation',
      })
    );
    render(
      <ContextAnswerPanel
        {...buildProps({ ...anchor, lessonContent, contextScope: 'selection' })}
        onSaveConversationNote={save}
      />
    );
    await act(async () => {
      await useChatMock.mock.lastCall?.[0].onToolCall({
        toolCall: { dynamic: false, input, toolCallId, toolName: 'requestAddToNotes' },
      });
    });
    expect(addToolOutputMock).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Aggiungi alle note' }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][1]).toMatchObject({
      selectedText: anchor.selectedText,
      exactTarget: { content: lessonContent, selector: { exact: anchor.selectedText } },
    });
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'requestAddToNotes',
      toolCallId,
      output: { status: 'saved', mode: 'new', annotationId: 'player-annotation' },
    });
  });

  test('rejects a blank historical anchor without substituting the original selection', async () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    render(
      <ContextAnswerPanel
        {...buildProps({
          lessonContent: 'La selezione originale appartiene alla lezione.',
          selectedText: 'selezione originale',
        })}
      />
    );

    const chatOptions = useChatMock.mock.calls.at(-1)?.[0] as {
      onToolCall: (args: {
        toolCall: {
          dynamic: false;
          input: { noteDraft: string; rationale: string; selectedTextDraft: string };
          toolCallId: string;
          toolName: string;
        };
      }) => Promise<void>;
    };
    await act(async () => {
      await chatOptions.onToolCall({
        toolCall: {
          dynamic: false,
          input: {
            noteDraft: 'Nota sulla selezione.',
            rationale: 'Conserva il passaggio utile.',
            selectedTextDraft: '   ',
          },
          toolCallId: 'tool-blank-anchor-note',
          toolName: 'requestAddToNotes',
        },
      });
    });

    expect(addToolOutputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        output: expect.objectContaining({ status: 'validation_error', code: 'unknown_passage' }),
      })
    );
  });

  test('accepts a refined anchor without applying the original selection context', async () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: sendMessageMock,
      status: 'ready',
    });
    render(
      <ContextAnswerPanel
        {...buildProps({
          contextAfter: 'vecchio dopo',
          contextBefore: 'vecchio prima',
          lessonContent: 'Il passaggio raffinato appartiene alla lezione.',
          selectedText: 'passaggio originale',
        })}
      />
    );

    const chatOptions = useChatMock.mock.calls.at(-1)?.[0] as {
      onToolCall: (args: {
        toolCall: {
          dynamic: false;
          input: { noteDraft: string; rationale: string; selectedTextDraft: string };
          toolCallId: string;
          toolName: string;
        };
      }) => Promise<void>;
    };
    await act(async () => {
      await chatOptions.onToolCall({
        toolCall: {
          dynamic: false,
          input: {
            noteDraft: 'Nota raffinata.',
            rationale: 'Il nuovo passaggio è più preciso.',
            selectedTextDraft: 'passaggio raffinato',
          },
          toolCallId: 'tool-refined-note',
          toolName: 'requestAddToNotes',
        },
      });
    });

    expect(addToolOutputMock).not.toHaveBeenCalled();
  });

  test('reveals retrieved material after the answer and opens an exact note target', async () => {
    const user = userEvent.setup();
    const onOpenLibraryReference = vi.fn();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-cross-course',
          role: 'assistant',
          parts: [
            {
              type: 'tool-searchLibrary',
              toolCallId: 'tool-library',
              state: 'output-available',
              input: { query: 'routing dinamico' },
              output: {
                hits: [
                  {
                    annotationId: 'annotation-2',
                    kind: 'annotation',
                    lessonId: 'lesson-2',
                    lessonTitle: 'Routing',
                    note: 'Confrontare i protocolli.',
                    projectId: 'project-2',
                    projectTitle: 'Reti',
                    snippet: 'Protocollo distance-vector',
                  },
                ],
              },
            },
            {
              type: 'tool-searchWeb',
              toolCallId: 'tool-web',
              state: 'output-available',
              input: { query: 'routing dinamico' },
              output: { sources: [] },
            },
            {
              type: 'tool-getProjectStructures',
              toolCallId: 'tool-structure',
              state: 'output-available',
              input: { projectIds: ['project-3'] },
              output: {
                projects: [
                  {
                    id: 'project-3',
                    sections: [{ id: 'lesson-3', title: 'BGP' }],
                    title: 'Reti avanzate',
                  },
                ],
              },
            },
            {
              type: 'tool-retrieveSourceArchive',
              toolCallId: 'tool-archive',
              state: 'output-available',
              input: { operation: 'read-file', path: 'src/client.cpp' },
              output: { status: 'ok' },
            },
            {
              type: 'text',
              text: 'Lezione corrente e materiale recuperato restano distinti.',
              state: 'done',
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(
      <ContextAnswerPanel
        {...buildProps({ id: 'context-cross-course' })}
        onOpenLibraryReference={onOpenLibraryReference}
      />
    );

    const activity = screen.getByTestId('chat-tool-activity');
    expect(within(activity).getByText('Ricerca contenuti')).toBeInTheDocument();
    expect(within(activity).getByText('Ricerca web')).toBeInTheDocument();
    expect(within(activity).getByText('Struttura corsi')).toBeInTheDocument();
    expect(within(activity).getByText('Consulta sorgente')).toBeInTheDocument();
    expect(activity).toHaveTextContent('→');
    const retrievedMaterial = screen.getByTestId('library-tool-references');
    expect(retrievedMaterial).not.toHaveAttribute('open');
    expect(
      within(retrievedMaterial).getByText('Materiale recuperato').closest('summary')
    ).toHaveAccessibleName('Materiale recuperato');

    await user.click(within(retrievedMaterial).getByText('Materiale recuperato'));

    expect(retrievedMaterial).toHaveAttribute('open');
    expect(screen.getByRole('button', { name: 'Apri corso "Reti avanzate"' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Apri lezione "BGP" nel corso "Reti avanzate"' })
    ).toBeNull();

    await user.click(
      screen.getByRole('button', { name: 'Apri nota in "Routing" nel corso "Reti"' })
    );

    expect(onOpenLibraryReference).toHaveBeenCalledWith({
      annotationId: 'annotation-2',
      hasNote: true,
      kind: 'annotation',
      lessonId: 'lesson-2',
      lessonTitle: 'Routing',
      projectId: 'project-2',
      projectTitle: 'Reti',
    });
  });

  test('keeps retrieved material hidden until automatic continuation completes without scrolling', () => {
    const streamingMessage = {
      id: 'assistant-streaming-references',
      role: 'assistant' as const,
      parts: [
        {
          type: 'text',
          text: 'Sto preparando la risposta.',
          state: 'streaming',
        },
      ] as Array<Record<string, unknown>>,
    };
    lastAssistantMessageIsCompleteWithToolCallsMock.mockImplementation(
      ({ messages }: { messages: Array<{ parts: Array<{ type: string }> }> }) =>
        !messages.at(-1)?.parts.some(part => part.type === 'step-start')
    );
    const chatState = {
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [streamingMessage],
      sendMessage: sendMessageMock,
      status: 'streaming' as 'ready' | 'streaming',
    };
    useChatMock.mockImplementation(() => chatState);

    const { rerender } = render(<ContextAnswerPanel {...buildProps()} />);
    const messagesContainer = document.querySelector(
      '[data-context-answer-target="messages-scroll"]'
    ) as HTMLDivElement;
    Object.defineProperty(messagesContainer, 'scrollHeight', { configurable: true, value: 640 });
    messagesContainer.scrollTop = 72;

    streamingMessage.parts.push({
      type: 'tool-searchLibrary',
      toolCallId: 'tool-streaming-library',
      state: 'output-available',
      input: { query: 'routing' },
      output: {
        hits: [
          {
            lessonId: 'lesson-2',
            lessonTitle: 'Routing',
            projectId: 'project-2',
            projectTitle: 'Reti',
          },
        ],
      },
    });
    rerender(<ContextAnswerPanel {...buildProps()} />);

    expect(screen.queryByTestId('library-tool-references')).toBeNull();
    expect(messagesContainer.scrollTop).toBe(72);

    streamingMessage.parts[0].state = 'done';
    chatState.status = 'ready';
    rerender(<ContextAnswerPanel {...buildProps()} />);

    expect(screen.queryByTestId('library-tool-references')).toBeNull();
    expect(messagesContainer.scrollTop).toBe(72);

    streamingMessage.parts.push(
      { type: 'step-start' },
      { type: 'text', text: 'Risposta completa.', state: 'done' }
    );
    rerender(<ContextAnswerPanel {...buildProps()} />);

    expect(screen.getByTestId('library-tool-references')).toBeInTheDocument();
    expect(messagesContainer.scrollTop).toBe(72);
  });

  test('keeps retrieved material hidden while note approval pauses the response', () => {
    const pausedMessage = {
      id: 'assistant-paused-references',
      role: 'assistant' as const,
      parts: [
        { type: 'text', text: 'Ho trovato materiale pertinente.', state: 'done' },
        {
          type: 'tool-searchLibrary',
          toolCallId: 'tool-paused-library',
          state: 'output-available',
          input: { query: 'routing' },
          output: {
            hits: [
              {
                hasContent: true,
                lessonId: 'lesson-2',
                lessonTitle: 'Routing',
                projectId: 'project-2',
                projectTitle: 'Reti',
              },
            ],
          },
        },
        {
          type: 'tool-requestAddToNotes',
          toolCallId: 'tool-paused-note',
          state: 'input-available',
          input: {
            noteDraft: 'Nota sul routing',
            rationale: 'Conserva il passaggio utile.',
            selectedTextDraft: 'Routing',
          },
        },
      ] as Array<Record<string, unknown>>,
    };
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [pausedMessage],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(<ContextAnswerPanel {...buildProps({ lessonContent: 'Routing' })} />);

    expect(screen.getByRole('button', { name: 'Aggiungi alle note' })).toBeInTheDocument();
    expect(screen.queryByTestId('library-tool-references')).toBeNull();
  });

  test('keeps retrieved material hidden after a partially streamed response fails', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: new Error('stream failed'),
      messages: [
        {
          id: 'assistant-failed-references',
          role: 'assistant',
          parts: [
            { type: 'text', text: 'Risposta incompleta.', state: 'streaming' },
            {
              type: 'tool-searchLibrary',
              toolCallId: 'tool-failed-library',
              state: 'output-available',
              input: { query: 'routing' },
              output: {
                hits: [
                  {
                    hasContent: true,
                    lessonId: 'lesson-2',
                    lessonTitle: 'Routing',
                    projectId: 'project-2',
                    projectTitle: 'Reti',
                  },
                ],
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'error',
    });

    render(<ContextAnswerPanel {...buildProps()} />);

    expect(screen.getByText('Risposta incompleta.')).toBeInTheDocument();
    expect(screen.queryByTestId('library-tool-references')).toBeNull();
  });

  test('keeps retrieved material hidden when a tool-only continuation fails', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: new Error('continuation failed'),
      messages: [
        {
          id: 'assistant-failed-tool-only-references',
          role: 'assistant',
          parts: [
            {
              type: 'tool-searchLibrary',
              toolCallId: 'tool-failed-only-library',
              state: 'output-available',
              input: { query: 'routing' },
              output: {
                hits: [
                  {
                    hasContent: true,
                    lessonId: 'lesson-2',
                    lessonTitle: 'Routing',
                    projectId: 'project-2',
                    projectTitle: 'Reti',
                  },
                ],
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'error',
    });

    render(<ContextAnswerPanel {...buildProps()} />);

    expect(screen.getByTestId('chat-tool-activity')).toBeInTheDocument();
    expect(screen.queryByTestId('library-tool-references')).toBeNull();
  });

  test('keeps an expanded completed-turn disclosure mounted while a later answer streams', async () => {
    const user = userEvent.setup();
    const completedMessage = {
      id: 'assistant-completed-references',
      role: 'assistant' as const,
      parts: [
        { type: 'text', text: 'Prima risposta completa.', state: 'done' },
        {
          type: 'tool-searchLibrary',
          toolCallId: 'tool-completed-library',
          state: 'output-available',
          input: { query: 'routing' },
          output: {
            hits: [
              {
                hasContent: true,
                lessonId: 'lesson-2',
                lessonTitle: 'Routing',
                projectId: 'project-2',
                projectTitle: 'Reti',
              },
            ],
          },
        },
      ],
    };
    const chatState = {
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [completedMessage] as Array<Record<string, unknown>>,
      sendMessage: sendMessageMock,
      status: 'ready' as 'ready' | 'streaming',
    };
    useChatMock.mockImplementation(() => chatState);

    const { rerender } = render(<ContextAnswerPanel {...buildProps()} />);
    const completedDisclosure = screen.getByTestId('library-tool-references');
    await user.click(within(completedDisclosure).getByText('Materiale recuperato'));
    expect(completedDisclosure).toHaveAttribute('open');

    chatState.messages.push(
      {
        id: 'user-follow-up',
        role: 'user',
        parts: [{ type: 'text', text: 'Approfondisci.', state: 'done' }],
      },
      {
        id: 'assistant-active-stream',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Seconda risposta in corso.', state: 'streaming' }],
      }
    );
    chatState.status = 'streaming';
    rerender(<ContextAnswerPanel {...buildProps()} />);

    expect(completedDisclosure).toBeInTheDocument();
    expect(completedDisclosure).toHaveAttribute('open');
    expect(screen.getAllByTestId('library-tool-references')).toHaveLength(1);
  });

  test('marks a recovered lesson without generated content as unavailable', async () => {
    const user = userEvent.setup();
    const onOpenLibraryReference = vi.fn();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-unavailable-lesson',
          role: 'assistant',
          parts: [
            {
              type: 'tool-getLessonDetails',
              toolCallId: 'tool-unavailable-lesson',
              state: 'output-available',
              input: { requests: [{ projectId: 'project-2', lessonIds: ['lesson-2'] }] },
              output: {
                lessonsByProject: [
                  {
                    projectId: 'project-2',
                    projectTitle: 'Reti',
                    lessons: [{ content: '', id: 'lesson-2', title: 'Routing' }],
                  },
                ],
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(
      <ContextAnswerPanel
        {...buildProps({ id: 'context-unavailable-lesson' })}
        onOpenLibraryReference={onOpenLibraryReference}
      />
    );

    await user.click(
      within(screen.getByTestId('library-tool-references')).getByText('Materiale recuperato')
    );

    const unavailableLesson = screen.getByRole('button', {
      name: 'Routing: Lezione non ancora generata',
    });
    expect(unavailableLesson).toBeDisabled();
    await user.click(unavailableLesson);
    expect(onOpenLibraryReference).not.toHaveBeenCalled();
  });

  test('marks a recovered annotation on a contentless lesson as unavailable', async () => {
    const user = userEvent.setup();
    const onOpenLibraryReference = vi.fn();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-unavailable-annotation',
          role: 'assistant',
          parts: [
            {
              type: 'tool-searchLibrary',
              toolCallId: 'tool-unavailable-annotation',
              state: 'output-available',
              input: { query: 'nota routing' },
              output: {
                hits: [
                  {
                    anchorKind: 'selection',
                    annotationId: 'annotation-2',
                    hasContent: false,
                    lessonId: 'lesson-2',
                    lessonTitle: 'Routing',
                    note: 'Nota routing',
                    projectId: 'project-2',
                    projectTitle: 'Reti',
                  },
                ],
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(
      <ContextAnswerPanel
        {...buildProps({ id: 'context-unavailable-annotation' })}
        onOpenLibraryReference={onOpenLibraryReference}
      />
    );

    await user.click(
      within(screen.getByTestId('library-tool-references')).getByText('Materiale recuperato')
    );
    const unavailableAnnotation = screen.getByRole('button', {
      name: 'Routing: Lezione non ancora generata',
    });
    expect(unavailableAnnotation).toBeDisabled();
    await user.click(unavailableAnnotation);
    expect(onOpenLibraryReference).not.toHaveBeenCalled();
  });

  test('marks a recovered artifact on a contentless lesson as unavailable', async () => {
    const user = userEvent.setup();
    const onOpenLibraryReference = vi.fn();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-unavailable-artifact',
          role: 'assistant',
          parts: [
            {
              type: 'tool-getLearningArtifacts',
              toolCallId: 'tool-unavailable-artifact',
              state: 'output-available',
              input: { projectIds: ['project-2'] },
              output: {
                artifacts: [
                  {
                    ...crossCourseArtifact.summary,
                    hasContent: false,
                  },
                ],
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(
      <ContextAnswerPanel
        {...buildProps({ id: 'context-unavailable-artifact' })}
        onOpenLibraryReference={onOpenLibraryReference}
      />
    );

    await user.click(
      within(screen.getByTestId('library-tool-references')).getByText('Materiale recuperato')
    );
    const unavailableArtifact = screen.getByRole('button', {
      name: 'Routing: Lezione non ancora generata',
    });
    expect(unavailableArtifact).toBeDisabled();
    await user.click(unavailableArtifact);
    expect(onOpenLibraryReference).not.toHaveBeenCalled();
  });

  test('opens a note-less inline highlight at its exact passage', async () => {
    const user = userEvent.setup();
    const onOpenLibraryReference = vi.fn();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-highlight',
          role: 'assistant',
          parts: [
            {
              type: 'tool-getLessonDetails',
              toolCallId: 'tool-highlight',
              state: 'output-available',
              input: { requests: [{ projectId: 'project-2', lessonIds: ['lesson-2'] }] },
              output: {
                lessonsByProject: [
                  {
                    projectId: 'project-2',
                    projectTitle: 'Reti',
                    lessons: [
                      {
                        id: 'lesson-2',
                        title: 'Routing',
                        annotations: [
                          {
                            anchorKind: 'selection',
                            annotationId: 'highlight-2',
                            note: '',
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(
      <ContextAnswerPanel
        {...buildProps({ id: 'context-highlight' })}
        onOpenLibraryReference={onOpenLibraryReference}
      />
    );

    await user.click(
      screen.getByRole('button', {
        name: 'Apri evidenziazione in "Routing" nel corso "Reti"',
      })
    );
    expect(onOpenLibraryReference).toHaveBeenCalledWith({
      annotationId: 'highlight-2',
      hasNote: false,
      kind: 'annotation',
      lessonId: 'lesson-2',
      lessonTitle: 'Routing',
      projectId: 'project-2',
      projectTitle: 'Reti',
    });
  });

  test('opens a lesson-level note at its lesson instead of revealing a missing highlight', async () => {
    const user = userEvent.setup();
    const onOpenLibraryReference = vi.fn();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-lesson-note',
          role: 'assistant',
          parts: [
            {
              type: 'tool-searchLibrary',
              toolCallId: 'tool-lesson-note',
              state: 'output-available',
              input: { query: 'riepilogo' },
              output: {
                hits: [
                  {
                    anchorKind: 'lesson',
                    annotationId: 'lesson-note-1',
                    kind: 'annotation',
                    lessonId: 'lesson-2',
                    lessonTitle: 'Routing',
                    note: 'Riepilogo della lezione.',
                    projectId: 'project-2',
                    projectTitle: 'Reti',
                  },
                ],
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(
      <ContextAnswerPanel
        {...buildProps({ id: 'context-lesson-note' })}
        onOpenLibraryReference={onOpenLibraryReference}
      />
    );

    await user.click(
      screen.getByRole('button', { name: 'Apri lezione "Routing" nel corso "Reti"' })
    );
    expect(onOpenLibraryReference).toHaveBeenCalledWith({
      annotationId: undefined,
      kind: 'lesson',
      lessonId: 'lesson-2',
      lessonTitle: 'Routing',
      projectId: 'project-2',
      projectTitle: 'Reti',
    });
  });

  test.each([
    { actionLabel: /Scarta artefatto/i, actionName: 'discard', nested: false },
    { actionLabel: /Sostituisci artefatto/i, actionName: 'replace', nested: false },
    { actionLabel: /Sostituisci artefatto/i, actionName: 'replace', nested: true },
  ])('shares regeneration lifecycle across source and draft surfaces on $actionName, nested=$nested', async ({
    actionLabel,
    actionName,
    nested,
  }) => {
    const user = userEvent.setup();
    let onToolCall:
      | ((args: {
          toolCall: {
            dynamic: false;
            input: Record<string, unknown>;
            toolCallId: string;
            toolName: 'getCurrentLessonArtifacts';
          };
        }) => Promise<void>)
      | undefined;
    let resolveReplacement: ((result: { error: string; succeeded: false }) => void) | undefined;
    const pendingReplacement = new Promise<{ error: string; succeeded: false }>(resolve => {
      resolveReplacement = resolve;
    });
    const onReplaceArtifactInLesson =
      actionName === 'replace'
        ? vi
            .fn()
            .mockImplementationOnce(() => pendingReplacement)
            .mockResolvedValue({ succeeded: true })
        : vi.fn().mockResolvedValue({ succeeded: true });
    generateLessonArtifactDraftMock.mockResolvedValue({
      artifactId: replacementDraftArtifact.summary.id,
      payload: replacementDraftArtifact,
      visual: replacementDraftArtifact.visual,
    });
    useChatMock.mockImplementation(options => {
      onToolCall = options.onToolCall;
      return {
        addToolOutput: addToolOutputMock,
        error: undefined,
        messages: [
          {
            id: 'assistant-artifacts-regeneration',
            role: 'assistant',
            parts: [
              {
                type: 'tool-getCurrentLessonArtifacts',
                toolCallId: 'tool-artifacts-regeneration',
                state: 'output-available',
                input: {},
                output: {
                  artifactCount: 1,
                  artifacts: [currentLessonArtifact.summary],
                  renderMode: 'attachments',
                  renderedArtifactCount: 1,
                },
              },
            ],
          },
        ],
        sendMessage: sendMessageMock,
        status: 'ready',
      };
    });

    render(
      <ContextAnswerPanel
        {...buildProps({ id: `context-multi-surface-${actionName}` })}
        onReplaceArtifactInLesson={onReplaceArtifactInLesson}
      />
    );

    await act(async () => {
      await onToolCall?.({
        toolCall: {
          dynamic: false,
          input: { renderMode: 'attachments' },
          toolCallId: 'tool-artifacts-regeneration',
          toolName: 'getCurrentLessonArtifacts',
        },
      });
    });

    await user.click(screen.getByRole('button', { name: /Apri mappa concettuale$/i }));
    await user.click(screen.getByRole('button', { name: /Rigenera artefatto/i }));
    const sourceDialog = screen.getByRole('dialog', { name: /mappa concettuale/i });
    await user.type(
      within(sourceDialog).getByLabelText(/Istruzioni rigenerazione/i),
      'Rendi la mappa piu leggibile.'
    );
    await user.click(within(sourceDialog).getByRole('button', { name: /Conferma rigenerazione/i }));

    const draftButton = await screen.findByRole('button', {
      name: /Apri mappa concettuale rivista/i,
    });
    expect(generateLessonArtifactDraftMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestKey: `context-replacement-${currentLessonArtifact.summary.id}`,
      })
    );
    expect(screen.queryByRole('button', { name: /Apri mappa concettuale$/i })).toBeNull();
    expect(screen.queryByText('Nuova bozza pronta.')).toBeNull();

    await user.click(draftButton);
    if (nested) {
      const nextDraft = {
        ...replacementDraftArtifact,
        summary: {
          ...replacementDraftArtifact.summary,
          id: 'generated-visual:second-revision',
          replacementOfArtifactId: replacementDraftArtifact.summary.id,
        },
        visual: { ...replacementDraftArtifact.visual, id: 'second-revision' },
      };
      generateLessonArtifactDraftMock.mockResolvedValue({
        artifactId: nextDraft.summary.id,
        payload: nextDraft,
        visual: nextDraft.visual,
      });
      await user.click(screen.getByRole('button', { name: /Rigenera artefatto/i }));
      await user.type(screen.getByLabelText(/Istruzioni rigenerazione/i), 'Semplifica ancora.');
      await user.click(screen.getByRole('button', { name: /Conferma rigenerazione/i }));
      await user.click(
        await screen.findByRole('button', { name: /Apri mappa concettuale rivista/i })
      );
    }
    await user.click(screen.getByRole('button', { name: actionLabel }));

    if (actionName === 'replace') {
      expect(screen.queryByRole('button', { name: /Apri mappa concettuale$/i })).toBeNull();
      expect(
        screen.getByRole('dialog', { name: /mappa concettuale rivista/i })
      ).toBeInTheDocument();

      await act(async () => {
        resolveReplacement?.({
          error: 'Il corso originale non è più attivo.',
          succeeded: false,
        });
        await pendingReplacement;
      });
      expect(await screen.findByText('Il corso originale non è più attivo.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Apri mappa concettuale$/i })).toBeNull();
      expect(
        screen.getByRole('dialog', { name: /mappa concettuale rivista/i })
      ).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: actionLabel }));
    }

    const persistedArtifactButtonName =
      actionName === 'replace' ? /Apri mappa concettuale rivista$/i : /Apri mappa concettuale$/i;
    expect(
      await screen.findByRole('button', { name: persistedArtifactButtonName })
    ).toBeInTheDocument();
    expect(screen.queryByText('Nuova bozza pronta.')).toBeNull();
    if (actionName === 'replace') {
      expect(onReplaceArtifactInLesson).toHaveBeenLastCalledWith(
        { lessonId: 'lesson-1', projectId: 'project-1' },
        currentLessonArtifact.summary.id,
        nested
          ? { ...replacementDraftArtifact.visual, id: 'second-revision' }
          : replacementDraftArtifact.visual
      );
      expect(onReplaceArtifactInLesson).toHaveBeenCalledTimes(2);

      addToolOutputMock.mockClear();
      await act(async () => {
        await onToolCall?.({
          toolCall: {
            dynamic: false,
            input: {},
            toolCallId: 'tool-replaced-origin-artifacts',
            toolName: 'getCurrentLessonArtifacts',
          },
        });
      });
      expect(addToolOutputMock).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCallId: 'tool-replaced-origin-artifacts',
          output: expect.objectContaining({
            artifacts: [
              expect.objectContaining({
                id: currentLessonArtifact.summary.id,
                title: replacementDraftArtifact.summary.title,
              }),
            ],
          }),
        })
      );
    }
  });

  test('shows fallback buttons after grace period when requestAddToNotes input is invalid', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-05-04T00:00:00Z'));

    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'tool-stuck-1',
              state: 'input-available',
              input: null,
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(<ContextAnswerPanel {...buildProps()} />);

    // Before grace: still showing spinner
    expect(screen.getByText('Sto caricando i dettagli della nota proposta...')).toBeTruthy();

    // Advance past grace period (2s): fallback warning + "No grazie" button
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(screen.getByText('Suggerimento non disponibile. Puoi riprovare.')).toBeTruthy();
    expect(screen.getAllByText('No grazie').length).toBeGreaterThanOrEqual(1);
    expect(addToolOutputMock).not.toHaveBeenCalled();

    vi.useRealTimers();
  });

  test.each([
    undefined,
    { rationale: 'Keep it.', selectedTextDraft: 'Lesson passage.' },
    { noteDraft: 'A useful note.', selectedTextDraft: 'Lesson passage.' },
    {
      noteDraft: 'A useful note.',
      rationale: 'Keep it.',
      selectedTextDraft: 'Lesson passage.',
      artifactIds: [1],
    },
  ])('settles malformed note input with actionable input recovery: %j', async input => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-05-04T00:00:00Z'));

    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'tool-stuck-2',
              state: 'input-available',
              input,
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(<ContextAnswerPanel {...buildProps()} />);

    // Hard timeout (15s): auto-reject
    await act(() => vi.advanceTimersByTimeAsync(16_000));

    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'requestAddToNotes',
      toolCallId: 'tool-stuck-2',
      output: { status: 'validation_error', code: 'invalid_input', recovery: 'rebuild_input' },
    });

    vi.useRealTimers();
  });

  test('does not apply fallback timer when requestAddToNotes input is valid', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-05-04T00:00:00Z'));

    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [
            {
              type: 'tool-requestAddToNotes',
              toolCallId: 'tool-ok',
              state: 'input-available',
              input: {
                noteDraft: 'Nota di test',
                rationale: 'Vale la pena',
                selectedTextDraft: 'G-buffer',
              },
            },
          ],
        },
      ],
      sendMessage: sendMessageMock,
      status: 'ready',
    });

    render(<ContextAnswerPanel {...buildProps()} />);

    // Valid input should show approve button immediately
    const approveButtons = screen.getAllByText('Aggiungi alle note');
    expect(approveButtons.length).toBeGreaterThanOrEqual(1);
    expect(addToolOutputMock).not.toHaveBeenCalled();

    // Advance past hard timeout — still no auto-reject
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(addToolOutputMock).not.toHaveBeenCalled();

    vi.useRealTimers();
  });
});
