import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import LessonPlayer from '../../components/workspace/playback/LessonPlayer';
import type { WorkspaceReaderContentModel } from '../../components/workspace/shell/types';
import { setAccountLocale } from '../../i18n/uiMessages';
import type { LearningArtifactRenderPayload } from '../../types';
import '../../styles/app.css';

setAccountLocale('it');
const layout = new URLSearchParams(location.search).has('layout');
const long = new URLSearchParams(location.search).has('long');
const mobile = new URLSearchParams(location.search).has('mobile');
const lessonTitle = 'Prova del fuoco';
const content = {
  sectionContent: layout
    ? `# Passaggio sintetico\n\n${long ? 'La descrizione collega ogni passaggio alla figura e mantiene il contesto durante la lettura. '.repeat(12) : 'Una breve spiegazione.'}\n\n{{VISUAL_EXAMPLE:layout-scene}}`
    : 'Una lezione di prova.',
  activeSectionGeneratedVisualsById: layout
    ? {
        'layout-scene': {
          id: 'layout-scene',
          kind: 'scene',
          code: '',
          createdAt: '',
          title: 'Passi sintetici',
          scene: {
            type: 'steps',
            title: 'Passi sintetici',
            body: '',
            quote: '',
            note: '',
            groups: [],
            items: ['Osserva', 'Collega', 'Verifica'].map(label => ({
              label,
              icon: '',
              detail:
                'Una descrizione abbastanza lunga da andare a capo anche nel lettore desktop, senza nascondere alcun passaggio della figura.',
            })),
          },
        },
      }
    : {},
  activeSectionTitle: lessonTitle,
  isDarkMode: new URLSearchParams(location.search).has('dark'),
  isMobileViewport: mobile,
  activeSectionAssetsById: {},
  activeSectionImageRefsById: {},
} as WorkspaceReaderContentModel;

document.documentElement.classList.toggle('dark', content.isDarkMode);

const example: LearningArtifactRenderPayload = {
  summary: {
    id: 'focus-example',
    title: 'Synthetic example',
    kind: 'generated-visual',
    projectId: 'focus-project',
    projectTitle: 'Playback focus',
    lessonId: 'focus-lesson',
    lessonTitle,
    previewMode: 'chip-only',
  },
  visual: {
    id: 'focus-example',
    kind: 'html',
    title: 'Synthetic example',
    code: '<p>A worked example.</p>',
    createdAt: '',
  },
};
const anotherExample: LearningArtifactRenderPayload = {
  summary: { ...example.summary, id: 'focus-alternate', title: 'Another example' },
  visual: { ...example.visual, id: 'focus-alternate', title: 'Another example' },
};

function Fixture() {
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  const [voice, setVoice] = useState('Kore');
  const [speed, setSpeed] = useState(1);
  return (
    <main style={{ height: '200vh', paddingTop: '50vh' }}>
      <button type="button" onClick={event => setOpener(event.currentTarget)}>
        Riproduci
      </button>
      <button type="button" id="reader-control">
        Reader control
      </button>
      {opener ? (
        <LessonPlayer
          projectId="focus-project"
          sectionId="focus-lesson"
          content={content}
          autoPlay={false}
          opener={opener}
          onClose={() => setOpener(null)}
          tts={{
            currentVoice: voice,
            playbackRate: speed,
            availableVoices: [
              { id: 'Kore', label: 'Kore', language: 'it' },
              { id: 'Puck', label: 'Puck', language: 'it' },
            ],
            onVoiceChange: setVoice,
            onSpeedChange: setSpeed,
          }}
          overlays={{
            contextAnswerSize: { width: 480, height: 400 },
            currentLessonArtifactPayloads: [example, anotherExample],
            libraryAssistantDataSource: {
              attachedContextRefs: [],
              folders: [],
              projects: [],
              loadProjectsById: async () => [],
              tree: {
                descendantProjectIdsByFolderId: {},
                folderById: {},
                placementByProjectId: {},
                rootNodes: [],
              },
            },
            onOpenLibraryReference: () => {},
            onSaveConversationNote: async () => ({
              saved: true,
              merged: false,
              annotationId: 'note',
            }),
            onUpdateConversationNote: async () => ({
              saved: true,
              merged: false,
              annotationId: 'note',
            }),
          }}
        />
      ) : null}
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Fixture root required');
createRoot(root).render(<Fixture />);
