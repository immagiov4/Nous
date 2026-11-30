// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UIMessage } from 'ai';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import HomeChatLibraryContextPicker from '../../../components/library/HomeChatLibraryContextPicker.tsx';
import ChatArtifactRenderer from '../../../components/shared/ChatArtifactRenderer.tsx';
import { setAccountLocale } from '../../../i18n/uiMessages.ts';
import type { LibraryTree } from '../../../types.ts';

const useChatMock = vi.fn();
const addToolOutputMock = vi.fn();
const generateLessonArtifactDraftMock = vi.fn();
const lastAssistantMessageIsCompleteWithToolCallsMock = vi.fn();
const stopMock = vi.fn();

class MockDefaultChatTransport<UI_MESSAGE extends UIMessage> {
  api: string;
  prepareSendMessagesRequest?: (options: {
    api: string;
    body: Record<string, unknown>;
    credentials?: RequestCredentials;
    headers?: HeadersInit;
    id: string;
    messageId?: string;
    messages: UI_MESSAGE[];
    requestMetadata?: unknown;
    trigger?: string;
  }) => Promise<unknown> | unknown;

  constructor({
    api,
    prepareSendMessagesRequest,
  }: {
    api: string;
    prepareSendMessagesRequest?: MockDefaultChatTransport<UI_MESSAGE>['prepareSendMessagesRequest'];
  }) {
    this.api = api;
    this.prepareSendMessagesRequest = prepareSendMessagesRequest;
  }
}

vi.mock('@ai-sdk/react', () => ({
  useChat: useChatMock,
}));

vi.mock('ai', () => ({
  DefaultChatTransport: MockDefaultChatTransport,
  isToolUIPart: (part: { type: string }) => part.type.startsWith('tool-'),
  lastAssistantMessageIsCompleteWithToolCalls: lastAssistantMessageIsCompleteWithToolCallsMock,
}));

vi.mock('../../../services/openrouter/transport/config.ts', () => ({
  getBackendUrl: () => 'http://localhost:3301',
}));

vi.mock('../../../services/auth/supabaseAuth.ts', () => ({
  fetchWithSupabaseAuth: vi.fn(),
}));

vi.mock('../../../services/openrouter/artifacts/artifactDrafts.ts', () => ({
  generateLessonArtifactDraft: generateLessonArtifactDraftMock,
}));

const { useLibraryAssistantChat } = await import(
  '../../../hooks/library/useLibraryAssistantChat.ts'
);

describe('useLibraryAssistantChat', () => {
  afterEach(() => vi.restoreAllMocks());
  test('rejects replacement when no draft exists without calling persistence', async () => {
    const replaceLessonGeneratedVisual = vi.fn();
    const { result } = renderHook(() =>
      useLibraryAssistantChat({
        folders: [],
        projects: [],
        tree: emptyTree,
        loadProjectsById: vi.fn(async () => []),
        replaceLessonGeneratedVisual,
      })
    );
    expect(
      await result.current.replaceLearningArtifact({
        artifactId: 'missing',
        replacementOfArtifactId: 'source',
      })
    ).toEqual({ succeeded: false });
    expect(replaceLessonGeneratedVisual).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    useChatMock.mockReset();
    addToolOutputMock.mockReset();
    generateLessonArtifactDraftMock.mockReset();
    lastAssistantMessageIsCompleteWithToolCallsMock.mockReset();
    lastAssistantMessageIsCompleteWithToolCallsMock.mockReturnValue(false);
    stopMock.mockReset();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage: vi.fn(),
      status: 'ready',
      stop: stopMock,
    });
  });

  const folder = {
    id: 'folder-1',
    name: 'Frontend',
    parentFolderId: null,
    createdAt: '2026-04-01T10:00:00.000Z',
    updatedAt: '2026-04-01T10:00:00.000Z',
    order: 1,
  };

  const project = {
    id: 'project-1',
    title: 'Corso TypeScript',
    sourceKind: 'document' as const,
    createdAt: '2026-04-01T10:00:00.000Z',
    updatedAt: '2026-04-01T10:00:00.000Z',
    lastOpenedAt: '2026-04-01T10:00:00.000Z',
    lessonCount: 1,
    completedCount: 0,
    exerciseCount: 0,
    completedExercises: 0,
    hasSourceFile: true,
    coverLabel: 'PDF',
  };

  const secondProject = {
    ...project,
    id: 'project-2',
    title: 'Corso React',
  };

  const emptyTree = {
    descendantProjectIdsByFolderId: {},
    folderById: {},
    placementByProjectId: {},
    rootNodes: [],
  };

  const loadedTree = {
    descendantProjectIdsByFolderId: {
      [folder.id]: [project.id],
    },
    folderById: {
      [folder.id]: folder,
    },
    placementByProjectId: {},
    rootNodes: [],
  };

  test('continues from lesson retrieval and artifact generation to the requested save tool', () => {
    lastAssistantMessageIsCompleteWithToolCallsMock.mockReturnValue(true);
    renderHook(() =>
      useLibraryAssistantChat({
        folders: [],
        loadProjectsById: vi.fn(async () => []),
        projects: [],
        tree: emptyTree,
      })
    );
    const messages = [
      {
        id: 'assistant-generated',
        role: 'assistant',
        parts: [
          { type: 'step-start' },
          {
            type: 'tool-getLessonDetails',
            toolCallId: 'retrieve',
            state: 'output-available',
            input: {},
            output: { lessons: [] },
          },
          { type: 'step-start' },
          {
            type: 'tool-generateLearningArtifact',
            toolCallId: 'generate',
            state: 'output-available',
            input: { prompt: 'Crea e salva uno schema.' },
            output: { artifactId: 'generated' },
          },
        ],
      },
    ];
    expect(useChatMock.mock.lastCall?.[0].sendAutomaticallyWhen({ messages })).toBe(true);
  });

  test('exposes the active AI SDK cancellation through the library message sender', () => {
    const { result } = renderHook(() =>
      useLibraryAssistantChat({
        folders: [],
        loadProjectsById: vi.fn(async () => []),
        projects: [],
        tree: emptyTree,
      })
    );

    act(() => result.current.sendLibraryMessage.stop?.());

    expect(stopMock).toHaveBeenCalledOnce();
  });

  test('does not revive a stopped client tool when a new library message starts', async () => {
    lastAssistantMessageIsCompleteWithToolCallsMock.mockReturnValue(true);
    let resolveProjects: (projects: never[]) => void = () => {};
    const projectsRequest = new Promise<never[]>(resolve => {
      resolveProjects = resolve;
    });
    const sendMessage = vi.fn(async () => {});
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-deferred-tool',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Risposta parziale', state: 'streaming' }],
        },
      ],
      sendMessage,
      status: 'streaming',
      stop: stopMock,
    });
    const { result } = renderHook(() =>
      useLibraryAssistantChat({
        folders: [],
        loadProjectsById: vi.fn(() => projectsRequest),
        projects: [],
        tree: emptyTree,
      })
    );
    const chatOptions = useChatMock.mock.calls[0]?.[0];
    let toolCallRequest: Promise<void> | undefined;

    act(() => {
      toolCallRequest = chatOptions.onToolCall({
        toolCall: {
          dynamic: false,
          input: {
            lessonId: 'lesson-1',
            projectId: 'project-1',
            prompt: 'Crea uno schema.',
          },
          toolCallId: 'deferred-artifact',
          toolName: 'generateLearningArtifact',
        },
      });
    });
    expect(chatOptions.sendAutomaticallyWhen({ messages: [] })).toBe(true);
    act(() => result.current.sendLibraryMessage.stop?.());
    expect(chatOptions.sendAutomaticallyWhen({ messages: [] })).toBe(false);
    expect(addToolOutputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'output-error',
        toolCallId: 'deferred-artifact',
      })
    );
    act(() => {
      void result.current.sendLibraryMessage('Nuova domanda');
    });
    expect(sendMessage).toHaveBeenCalledWith({ text: 'Nuova domanda' });
    expect(chatOptions.sendAutomaticallyWhen({ messages: [] })).toBe(true);
    await act(async () => {
      resolveProjects([]);
      await toolCallRequest;
    });

    expect(addToolOutputMock).toHaveBeenCalledOnce();
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'generateLearningArtifact',
      toolCallId: 'deferred-artifact',
      state: 'output-error',
      errorText: expect.stringMatching(/^(Cancelled|Annullato)$/),
    });
  });

  test('rejects a late stopped tool before starting the queued next response', async () => {
    let resolveStoppedResponse: () => void = () => {};
    const stoppedResponse = new Promise<void>(resolve => {
      resolveStoppedResponse = resolve;
    });
    const sendMessage = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => stoppedResponse)
      .mockResolvedValueOnce();
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [],
      sendMessage,
      status: 'streaming',
      stop: stopMock,
    });
    const loadProjectsById = vi.fn(async () => []);
    const { result } = renderHook(() =>
      useLibraryAssistantChat({
        folders: [],
        loadProjectsById,
        projects: [],
        tree: emptyTree,
      })
    );
    const onToolCall = useChatMock.mock.calls[0]?.[0]?.onToolCall;
    let stoppedSend: Promise<void> | undefined;
    let nextSend: Promise<void> | undefined;

    act(() => {
      stoppedSend = result.current.sendLibraryMessage('Prima domanda');
    });
    act(() => result.current.sendLibraryMessage.stop?.());
    act(() => {
      nextSend = result.current.sendLibraryMessage('Seconda domanda');
    });
    expect(sendMessage).toHaveBeenCalledOnce();

    await act(async () => {
      await onToolCall({
        toolCall: {
          dynamic: false,
          input: {
            lessonId: 'lesson-1',
            projectId: 'project-1',
            prompt: 'Crea lo schema della prima risposta.',
          },
          toolCallId: 'late-stopped-artifact',
          toolName: 'generateLearningArtifact',
        },
      });
    });
    expect(loadProjectsById).not.toHaveBeenCalled();
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'generateLearningArtifact',
      toolCallId: 'late-stopped-artifact',
      state: 'output-error',
      errorText: expect.stringMatching(/^(Cancelled|Annullato)$/),
    });

    await act(async () => {
      resolveStoppedResponse();
      await stoppedSend;
    });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    await nextSend;

    await act(async () => {
      await onToolCall({
        toolCall: {
          dynamic: false,
          input: {
            lessonId: 'lesson-1',
            projectId: 'project-1',
            prompt: 'Crea lo schema della seconda risposta.',
          },
          toolCallId: 'current-artifact',
          toolName: 'generateLearningArtifact',
        },
      });
    });
    expect(loadProjectsById).toHaveBeenCalledOnce();
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'generateLearningArtifact',
      toolCallId: 'current-artifact',
      output: {
        artifact: null,
        error: expect.stringMatching(
          /^(I couldn't find the target lesson\.|Non ho trovato la lezione target\.)$/
        ),
      },
    });
  });

  test('terminalizes only pending tools from the active library turn', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-old-note',
          role: 'assistant',
          parts: [
            {
              input: { noteDraft: 'Nota precedente' },
              state: 'input-available',
              toolCallId: 'old-note-request',
              type: 'tool-requestSaveLearningArtifactNote',
            },
          ],
        },
        {
          id: 'assistant-active',
          role: 'assistant',
          parts: [
            {
              input: { query: 'domanda corrente' },
              state: 'input-available',
              toolCallId: 'active-search',
              type: 'tool-searchLibrary',
            },
          ],
        },
      ],
      sendMessage: vi.fn(),
      status: 'streaming',
      stop: stopMock,
    });
    const { result } = renderHook(() =>
      useLibraryAssistantChat({
        folders: [],
        loadProjectsById: vi.fn(async () => []),
        projects: [],
        tree: emptyTree,
      })
    );

    act(() => result.current.sendLibraryMessage.stop?.());

    expect(addToolOutputMock).toHaveBeenCalledOnce();
    expect(addToolOutputMock).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: 'active-search' })
    );
    expect(addToolOutputMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: 'old-note-request' })
    );
  });

  test('preserves a prior note decision when Stop precedes the new assistant reply', () => {
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-old-note',
          role: 'assistant',
          parts: [
            {
              input: { noteDraft: 'Nota precedente' },
              state: 'input-available',
              toolCallId: 'old-note-request',
              type: 'tool-requestSaveLearningArtifactNote',
            },
          ],
        },
        {
          id: 'user-new-question',
          role: 'user',
          parts: [{ type: 'text', text: 'Nuova domanda' }],
        },
      ],
      sendMessage: vi.fn(),
      status: 'submitted',
      stop: stopMock,
    });
    const { result } = renderHook(() =>
      useLibraryAssistantChat({
        folders: [],
        loadProjectsById: vi.fn(async () => []),
        projects: [],
        tree: emptyTree,
      })
    );

    act(() => result.current.sendLibraryMessage.stop?.());

    expect(stopMock).toHaveBeenCalledOnce();
    expect(addToolOutputMock).not.toHaveBeenCalled();
  });

  test('sends the latest web-search preference through the initial transport instance', async () => {
    const stableFolders = [folder];
    const stableProjects = [project];
    const loadProjectsById = vi.fn(async () => []);

    const { result } = renderHook(() =>
      useLibraryAssistantChat({
        folders: stableFolders,
        loadProjectsById,
        projects: stableProjects,
        tree: loadedTree,
      })
    );

    const initialTransport = useChatMock.mock.calls[0]?.[0]
      ?.transport as MockDefaultChatTransport<UIMessage>;
    expect(initialTransport).toBeDefined();

    await act(async () => {
      result.current.setWebSearch(true);
    });

    expect(useChatMock.mock.calls.at(-1)?.[0]?.transport).toBe(initialTransport);

    const preparedRequest = await initialTransport.prepareSendMessagesRequest?.({
      api: 'http://localhost:3301/api/chat/library',
      body: {},
      credentials: undefined,
      headers: { 'X-Existing-Header': 'kept' },
      id: 'chat-1',
      messageId: undefined,
      messages: [],
      requestMetadata: undefined,
      trigger: 'submit-message',
    });

    expect(preparedRequest).toMatchObject({
      body: {
        toolPreferences: expect.objectContaining({
          webSearch: true,
        }),
      },
    });
    expect(
      (preparedRequest as { body?: Record<string, unknown> }).body?.modelOverride
    ).toBeUndefined();
    expect((preparedRequest as { headers?: Record<string, string> }).headers).toEqual({
      'X-Existing-Header': 'kept',
    });
  });

  test('uses the latest whole-library scope after library hydration on the initial transport instance', async () => {
    const loadProjectsById = vi.fn(async () => []);

    const { rerender } = renderHook(
      ({ folders, projects, tree }) =>
        useLibraryAssistantChat({
          folders,
          loadProjectsById,
          projects,
          tree,
        }),
      {
        initialProps: {
          folders: [] as (typeof folder)[],
          projects: [] as (typeof project)[],
          tree: emptyTree,
        },
      }
    );

    const initialTransport = useChatMock.mock.calls[0]?.[0]
      ?.transport as MockDefaultChatTransport<UIMessage>;
    expect(initialTransport).toBeDefined();

    rerender({
      folders: [folder],
      projects: [project],
      tree: loadedTree,
    });

    const preparedRequest = await initialTransport.prepareSendMessagesRequest?.({
      api: 'http://localhost:3301/api/chat/library',
      body: {},
      credentials: undefined,
      headers: {},
      id: 'chat-2',
      messageId: undefined,
      messages: [],
      requestMetadata: undefined,
      trigger: 'submit-message',
    });

    expect(preparedRequest).toMatchObject({
      body: {
        resolvedScopeSummary: expect.objectContaining({
          isWholeLibraryScope: true,
          scopeProjectIds: [project.id],
          scopeSummary: 'Intero archivio server (1 corsi disponibili).',
        }),
      },
    });
  });

  test('folder selection replaces descendant refs and deselection clears the whole subtree', () => {
    const treeWithTwoProjects = {
      ...loadedTree,
      descendantProjectIdsByFolderId: {
        [folder.id]: [project.id, secondProject.id],
      },
    };
    const { result } = renderHook(() =>
      useLibraryAssistantChat({
        folders: [folder],
        loadProjectsById: vi.fn(async () => []),
        projects: [project, secondProject],
        tree: treeWithTwoProjects,
      })
    );

    act(() => {
      result.current.toggleAttachedContextRef({
        id: project.id,
        kind: 'project',
        label: project.title,
      });
      result.current.toggleAttachedContextRef({
        id: folder.id,
        kind: 'folder',
        label: folder.name,
      });
    });

    expect(result.current.attachedContextRefs).toEqual([
      {
        id: folder.id,
        kind: 'folder',
        label: folder.name,
      },
    ]);
    expect(result.current.scopeSummary.scopeProjectIds).toEqual([project.id, secondProject.id]);

    act(() => {
      result.current.toggleAttachedContextRef({
        id: project.id,
        kind: 'project',
        label: project.title,
      });
      result.current.toggleAttachedContextRef({
        id: folder.id,
        kind: 'folder',
        label: folder.name,
      });
    });

    expect(result.current.attachedContextRefs).toEqual([]);
  });

  test.each([
    'it',
    'en',
  ] as const)('keeps %s inherited picker state and submitted scope consistent', async locale => {
    setAccountLocale(locale);
    const user = userEvent.setup();
    const tree: LibraryTree = {
      ...loadedTree,
      rootNodes: [
        {
          id: folder.id,
          kind: 'folder',
          order: 1,
          folder,
          descendantProjectIds: [project.id],
          children: [{ id: project.id, kind: 'project', order: 1, project }],
        },
      ],
    };
    let chat!: ReturnType<typeof useLibraryAssistantChat>;
    function Picker() {
      chat = useLibraryAssistantChat({
        folders: [folder],
        projects: [project, secondProject],
        tree,
        loadProjectsById: async () => [],
      });
      return (
        <HomeChatLibraryContextPicker
          attachedContextRefs={chat.attachedContextRefs}
          close={() => {}}
          isLibraryLoading={false}
          isMobileViewport={false}
          libraryTree={tree}
          menuAlign="start"
          menuRef={{ current: null }}
          menuVerticalPlacement="below"
          onToggleContextRef={chat.toggleAttachedContextRef}
          onUploadSourceClick={() => {}}
        />
      );
    }
    const inheritedHint =
      locale === 'it'
        ? 'Incluso dalla cartella. Deseleziona la cartella per escluderlo.'
        : 'Included by folder. Deselect the folder to exclude it.';
    const view = render(<Picker />);
    const transport = useChatMock.mock.calls.at(-1)?.[0].transport;
    const assertSubmittedScope = async (ids: string[], wholeLibrary = false) => {
      const request = await transport.prepareSendMessagesRequest({ id: 'scope', messages: [] });
      expect(request.body.attachedContextRefs).toEqual(chat.attachedContextRefs);
      expect(request.body.toolPreferences.attachedContextRefs).toEqual(chat.attachedContextRefs);
      expect(request.body.resolvedScopeSummary).toMatchObject({
        scopeProjectIds: ids,
        isWholeLibraryScope: wholeLibrary,
      });
    };
    try {
      const parent = screen.getByRole('checkbox', { name: folder.name });
      const child = screen.getByRole('checkbox', { name: project.title });
      expect(screen.queryByText(inheritedHint)).not.toBeInTheDocument();
      await user.click(parent);
      expect(child).toBeChecked();
      expect(child).toBeDisabled();
      expect(screen.getByText(inheritedHint)).toBeInTheDocument();
      expect(child).toHaveAccessibleDescription(inheritedHint);
      await assertSubmittedScope([project.id]);
      const inheritedRefs = chat.attachedContextRefs;
      await user.click(child);
      act(() =>
        chat.toggleAttachedContextRef({ id: project.id, kind: 'project', label: project.title })
      );
      expect(chat.attachedContextRefs).toBe(inheritedRefs);
      await assertSubmittedScope([project.id]);
      await user.click(parent);
      expect(child).not.toBeChecked();
      expect(child).toBeEnabled();
      expect(child).not.toHaveAccessibleDescription();
      expect(screen.queryByText(inheritedHint)).not.toBeInTheDocument();
      // With no attachments, the existing contract uses the whole library.
      await assertSubmittedScope([project.id, secondProject.id], true);
      await user.click(child);
      expect(child).toBeChecked();
      expect(child).toBeEnabled();
      expect(child).not.toHaveAccessibleDescription();
      expect(screen.queryByText(inheritedHint)).not.toBeInTheDocument();
      await assertSubmittedScope([project.id]);
      // A child explicitly selected first becomes inherited when its folder is attached.
      act(() =>
        chat.toggleAttachedContextRef({ id: folder.id, kind: 'folder', label: folder.name })
      );
      expect(child).toBeChecked();
      expect(child).toBeDisabled();
      expect(screen.getByText(inheritedHint)).toBeInTheDocument();
      expect(child).toHaveAccessibleDescription(inheritedHint);
      expect(chat.attachedContextRefs).toEqual([
        { id: folder.id, kind: 'folder', label: folder.name },
      ]);
      await assertSubmittedScope([project.id]);
      await user.click(parent);
      expect(child).not.toBeChecked();
      expect(child).toBeEnabled();
      await assertSubmittedScope([project.id, secondProject.id], true);
    } finally {
      view.unmount();
      setAccountLocale(null);
    }
  });

  test('exposes a semantic new-course handoff requested by the library model', async () => {
    lastAssistantMessageIsCompleteWithToolCallsMock.mockReturnValue(true);
    const { result } = renderHook(() =>
      useLibraryAssistantChat({
        folders: [folder],
        loadProjectsById: vi.fn(async () => []),
        projects: [project],
        tree: loadedTree,
      })
    );
    const onToolCall = useChatMock.mock.calls[0]?.[0]?.onToolCall;
    const sendAutomaticallyWhen = useChatMock.mock.calls[0]?.[0]?.sendAutomaticallyWhen;

    await act(async () => {
      await onToolCall({
        toolCall: {
          dynamic: false,
          input: { topic: 'pixel art' },
          toolCallId: 'course-assessment-1',
          toolName: 'startCourseAssessment',
        },
      });
    });

    expect(result.current.courseAssessmentRequest).toEqual({ topic: 'pixel art' });
    expect(stopMock).toHaveBeenCalledOnce();
    expect(sendAutomaticallyWhen({ messages: [] })).toBe(false);
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'startCourseAssessment',
      toolCallId: 'course-assessment-1',
      output: {
        handoffRequested: true,
        topic: 'pixel art',
      },
    });

    act(() => {
      result.current.consumeCourseAssessmentRequest();
    });

    expect(result.current.courseAssessmentRequest).toBeNull();
  });

  test('terminalizes a parallel client tool when the library hands off to a new course', async () => {
    lastAssistantMessageIsCompleteWithToolCallsMock.mockReturnValue(true);
    let resolveProjects: (projects: never[]) => void = () => {};
    const projectsRequest = new Promise<never[]>(resolve => {
      resolveProjects = resolve;
    });
    const { result } = renderHook(() =>
      useLibraryAssistantChat({
        folders: [],
        loadProjectsById: vi.fn(() => projectsRequest),
        projects: [],
        tree: emptyTree,
      })
    );
    const onToolCall = useChatMock.mock.calls[0]?.[0]?.onToolCall;
    let deferredToolCall: Promise<void> | undefined;

    act(() => {
      deferredToolCall = onToolCall({
        toolCall: {
          dynamic: false,
          input: {
            lessonId: 'lesson-1',
            projectId: 'project-1',
            prompt: 'Crea uno schema.',
          },
          toolCallId: 'parallel-artifact',
          toolName: 'generateLearningArtifact',
        },
      });
    });
    await act(async () => {
      await onToolCall({
        toolCall: {
          dynamic: false,
          input: { topic: 'pixel art' },
          toolCallId: 'course-assessment-1',
          toolName: 'startCourseAssessment',
        },
      });
    });

    expect(result.current.courseAssessmentRequest).toEqual({ topic: 'pixel art' });
    expect(stopMock).toHaveBeenCalledOnce();
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'generateLearningArtifact',
      toolCallId: 'parallel-artifact',
      state: 'output-error',
      errorText: expect.stringMatching(/^(Cancelled|Annullato)$/),
    });
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'startCourseAssessment',
      toolCallId: 'course-assessment-1',
      output: { handoffRequested: true, topic: 'pixel art' },
    });

    await act(async () => {
      resolveProjects([]);
      await deferredToolCall;
    });
    expect(addToolOutputMock).toHaveBeenCalledTimes(2);
  });

  test('terminalizes a streamed sibling tool when the library hands off to a new course', async () => {
    lastAssistantMessageIsCompleteWithToolCallsMock.mockReturnValue(true);
    useChatMock.mockReturnValue({
      addToolOutput: addToolOutputMock,
      error: undefined,
      messages: [
        {
          id: 'assistant-handoff',
          role: 'assistant',
          parts: [
            {
              input: { query: 'materiale correlato' },
              state: 'input-available',
              toolCallId: 'parallel-search',
              type: 'tool-searchLibrary',
            },
          ],
        },
      ],
      sendMessage: vi.fn(),
      status: 'streaming',
      stop: stopMock,
    });
    const { result } = renderHook(() =>
      useLibraryAssistantChat({
        folders: [],
        loadProjectsById: vi.fn(async () => []),
        projects: [],
        tree: emptyTree,
      })
    );
    const onToolCall = useChatMock.mock.calls[0]?.[0]?.onToolCall;
    await act(async () => {
      await onToolCall({
        toolCall: {
          dynamic: false,
          input: { topic: 'pixel art' },
          toolCallId: 'course-assessment-1',
          toolName: 'startCourseAssessment',
        },
      });
    });

    expect(result.current.courseAssessmentRequest).toEqual({ topic: 'pixel art' });
    expect(stopMock).toHaveBeenCalledOnce();
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'searchLibrary',
      toolCallId: 'parallel-search',
      state: 'output-error',
      errorText: expect.stringMatching(/^(Cancelled|Annullato)$/),
    });
    expect(addToolOutputMock).toHaveBeenCalledWith({
      tool: 'startCourseAssessment',
      toolCallId: 'course-assessment-1',
      output: { handoffRequested: true, topic: 'pixel art' },
    });
    expect(addToolOutputMock).toHaveBeenCalledTimes(2);
  });

  test.each([
    'scene',
    'image',
    'html',
  ] as const)('forwards %s and reuses the source artifact identity across regeneration attempts', async requestedVisualKind => {
    const sourceArtifact = {
      summary: {
        id: 'project-1:lesson-1:generated-visual:visual-1',
        kind: 'generated-visual' as const,
        lessonId: 'lesson-1',
        lessonTitle: 'Titolo',
        previewMode: 'thumbnail' as const,
        projectId: 'project-1',
        projectTitle: 'Corso TypeScript',
        title: 'Mappa concettuale',
      },
      visual: {
        code: '<svg viewBox="0 0 680 120"></svg>',
        createdAt: '2026-08-01T10:00:00.000Z',
        id: 'visual-1',
        kind: 'svg' as const,
        title: 'Mappa concettuale',
      },
    };
    const replacementArtifact = {
      summary: {
        ...sourceArtifact.summary,
        id: 'project-1:lesson-1:generated-visual:visual-2',
        replacementOfArtifactId: sourceArtifact.summary.id,
      },
      visual: {
        ...sourceArtifact.visual,
        id: 'visual-2',
      },
    };
    generateLessonArtifactDraftMock
      .mockResolvedValueOnce({
        artifactId: sourceArtifact.summary.id,
        payload: sourceArtifact,
        visual: sourceArtifact.visual,
      })
      .mockResolvedValue({
        artifactId: replacementArtifact.summary.id,
        payload: replacementArtifact,
        visual: replacementArtifact.visual,
      });
    const snapshot = {
      id: 'project-1',
      learningPlan: {
        applicationExercisePlanningStatus: 'not-run',
        modules: [
          {
            children: [
              {
                content: 'Contenuto della lezione.',
                description: 'Descrizione',
                id: 'lesson-1',
                isCompleted: false,
                kind: 'lesson',
                title: 'Titolo',
                type: 'core',
              },
            ],
            id: 'module-1',
            title: 'Modulo',
          },
        ],
        summary: 'Sintesi',
        title: 'Corso TypeScript',
      },
    };
    const loadProjectsById = vi.fn(async () => [snapshot as never]);
    const replaceLessonGeneratedVisual = vi
      .fn()
      .mockResolvedValue({ replaced: false, error: 'Replacement failed' });
    const { result } = renderHook(() =>
      useLibraryAssistantChat({
        replaceLessonGeneratedVisual,
        folders: [folder],
        loadProjectsById,
        projects: [project],
        tree: loadedTree,
      })
    );
    const onToolCall = useChatMock.mock.calls[0]?.[0]?.onToolCall;

    await act(async () => {
      await onToolCall({
        toolCall: {
          dynamic: false,
          input: {
            lessonId: 'lesson-1',
            projectId: 'project-1',
            prompt: 'Crea una mappa concettuale.',
            requestedVisualKind,
          },
          toolCallId: 'initial-artifact',
          toolName: 'generateLearningArtifact',
        },
      });
    });
    expect(generateLessonArtifactDraftMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ requestedVisualKind })
    );
    await act(async () => {
      await result.current.regenerateLearningArtifact({
        artifactId: sourceArtifact.summary.id,
        instructions: 'Rendila più leggibile.',
      });
    });
    await act(async () => {
      await result.current.regenerateLearningArtifact({
        artifactId: sourceArtifact.summary.id,
        instructions: 'Rendila più leggibile.',
      });
    });

    await act(async () => {
      expect(
        await result.current.replaceLearningArtifact({
          artifactId: replacementArtifact.summary.id,
          replacementOfArtifactId: sourceArtifact.summary.id,
        })
      ).toEqual({ succeeded: false, error: "Non sono riuscito a sostituire l'artefatto." });
    });
    expect(
      result.current.replacementDraftPayloads.some(
        payload => payload.summary.id === replacementArtifact.summary.id
      )
    ).toBe(true);
    replaceLessonGeneratedVisual.mockResolvedValue({ replaced: true });
    await act(async () => {
      expect(
        await result.current.replaceLearningArtifact({
          artifactId: replacementArtifact.summary.id,
          replacementOfArtifactId: sourceArtifact.summary.id,
        })
      ).toEqual({ succeeded: true });
    });
    expect(result.current.replacementDraftPayloads).toHaveLength(0);
    const diagnosticLog = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    replaceLessonGeneratedVisual.mockResolvedValue({
      replaced: false,
      error: 'Replacement failed; secret=private-token user@example.test',
    });
    // Regenerate a recoverable draft before exercising the renderer boundary.
    await act(async () => {
      await result.current.regenerateLearningArtifact({
        artifactId: sourceArtifact.summary.id,
        instructions: 'Riprova.',
      });
    });
    render(
      <ChatArtifactRenderer
        artifacts={[replacementArtifact]}
        isDarkMode={false}
        onReplaceArtifact={result.current.replaceLearningArtifact}
        openArtifactIdOverride={replacementArtifact.summary.id}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /Sostituisci artefatto/i }));
    expect(
      await screen.findByText("Non sono riuscito a sostituire l'artefatto.")
    ).toBeInTheDocument();
    expect(screen.queryByText('Replacement failed')).toBeNull();
    expect(diagnosticLog).toHaveBeenCalledWith(
      '[Nous][Library] Artifact replacement failed.',
      'Replacement failed; secret=[RIMOSSO] [EMAIL RIMOSSA]'
    );
    expect(JSON.stringify(diagnosticLog.mock.calls)).not.toContain('private-token');
    expect(JSON.stringify(diagnosticLog.mock.calls)).not.toContain('user@example.test');
    expect(screen.queryByText('Artefatto sostituito.')).toBeNull();

    expect(
      generateLessonArtifactDraftMock.mock.calls.slice(1).map(([input]) => input.requestKey)
    ).toEqual([
      `library-replacement-${sourceArtifact.summary.id}`,
      `library-replacement-${sourceArtifact.summary.id}`,
      `library-replacement-${sourceArtifact.summary.id}`,
    ]);
  });
});
