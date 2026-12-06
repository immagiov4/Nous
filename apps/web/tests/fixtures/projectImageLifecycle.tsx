import { segmentLessonPlayback } from '@shared/playback/lessonPlayback';
import type { GeometryLessonScene } from '@shared/playback/lessonScene';
import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import GeneratedVisualFrame from '../../components/shared/GeneratedVisualFrame';
import ResolvedPdfImage from '../../components/shared/ResolvedPdfImage';
import LessonPlaybackStage from '../../components/workspace/playback/LessonPlaybackStage';
import type { WorkspaceReaderContentModel } from '../../components/workspace/shell/types';
import { saveSupabaseSession } from '../../services/auth/supabaseAuth';
import '../../styles/app.css';

const projectId = 'image-lifecycle';
const token = 'synthetic-project-image-session';
const WIDTH = 640;
const HEIGHT = 480;
const commonsCredit = {
  title: 'Synthetic network diagram',
  author: 'Nous test fixture',
  license: 'Synthetic',
  licenseUrl: '',
  source: 'https://commons.wikimedia.org/wiki/File:Synthetic.png',
};

async function syntheticAsset() {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const draw = canvas.getContext('2d');
  if (!draw) throw new Error('Expected a canvas context');
  draw.fillStyle = '#149a79';
  draw.fillRect(0, 0, WIDTH, HEIGHT);
  draw.fillStyle = '#fff';
  draw.font = '32px sans-serif';
  draw.fillText('192.168.1.0/25', 40, 80);
  draw.fillText('192.168.1.128/25', 40, 385);
  const dataUrl = canvas.toDataURL();
  const bytes = await (await fetch(dataUrl)).arrayBuffer();
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  return {
    dataUrl,
    asset: { id: hash, hash, byteSize: bytes.byteLength, mediaType: 'image/png' as const },
  };
}

function Lesson({ asset }: { asset: Awaited<ReturnType<typeof syntheticAsset>>['asset'] }) {
  const [open, setOpen] = useState(true);
  const [readerRevision, setReaderRevision] = useState(0);
  const [listeningTime, setListeningTime] = useState(2);
  const playbackStart = useRef<number | null>(null);
  const options = new URLSearchParams(location.search);
  const dark = options.has('dark');
  const photography = options.get('photography');
  const staticImage = photography === 'static';
  const zoomOut = photography === 'zoom-out';
  const listening = photography === 'listening' || staticImage || zoomOut;
  const title =
    photography === 'listening'
      ? 'Sfera e ombra sul piano blu'
      : photography === 'reader'
        ? 'Raggi da una sorgente puntiforme'
        : 'Reading a /25 network prefix';
  const sunburst = {
    kind: 'generated',
    provider: 'openai',
    model: 'gpt-image-2.6-sunburst',
  } as const;
  const scene: GeometryLessonScene = {
    type: 'geometry',
    title,
    body: '',
    groups: [],
    items: [],
    note: '',
    quote: '',
    autoplay: !staticImage,
    narration:
      'Start with the address range. Focus on the first subnet. Now trace the second subnet.',
    studioCues: staticImage
      ? []
      : [
          { anchor: 'Start with the address range.' },
          { anchor: 'Focus on the first subnet.' },
          { anchor: 'Now trace the second subnet.' },
        ],
    geometryStudio: {
      id: 'image-annotate',
      asset: { ...asset },
      spec: {
        title: photography ? title : 'Network address ranges',
        alt: photography ? title : 'Two network address ranges',
        image: {
          ...(listening ? sunburst : commonsCredit),
          width: WIDTH,
          height: HEIGHT,
        },
        beats: staticImage
          ? []
          : [
              { at: 'b1' },
              {
                at: 'b2',
                label: 'First subnet',
                region: { x: 0, y: 0, w: zoomOut ? 0.4 : 1, h: 0.48 },
              },
              zoomOut
                ? { at: 'b3', label: 'Overview' }
                : { at: 'b3', label: 'Second subnet', region: { x: 0, y: 0.52, w: 1, h: 0.48 } },
            ],
      },
    },
  };
  const { title: _title, ...sceneContent } = scene;
  const visual = {
    id: 'network-visual',
    slotId: 'network-visual',
    title,
    createdAt: '2026-11-29T00:00:00.000Z',
    render: { kind: 'scene' as const, scene: readerRevision ? { ...sceneContent, title } : scene },
  };
  const { id, ...visualContent } = visual;
  if (listening) {
    const sources = [{ type: 'markdown' as const, markdown: scene.narration }];
    const [block] = segmentLessonPlayback(sources);
    return (
      <main style={{ height: '100dvh', display: 'flex' }}>
        {staticImage && (
          <button type="button" onClick={() => setListeningTime(7)}>
            Seek forward
          </button>
        )}
        {zoomOut && (
          <button
            type="button"
            onClick={() => {
              playbackStart.current = performance.now();
            }}
          >
            Play transition
          </button>
        )}
        <LessonPlaybackStage
          block={{ ...block, prepared: { scene, motion: [] } }}
          content={
            {
              projectId,
              sectionContentBlocks: sources,
              isDarkMode: dark,
            } as WorkspaceReaderContentModel
          }
          duration={zoomOut ? 3 : 8}
          time={listeningTime}
          alignment={
            zoomOut
              ? { status: 'aligned', onsets: Array.from({ length: 15 }, (_, index) => index / 5) }
              : undefined
          }
          readTime={
            zoomOut
              ? () =>
                  playbackStart.current === null
                    ? 1.8
                    : 1.8 + (performance.now() - playbackStart.current) / 1000
              : undefined
          }
        />
      </main>
    );
  }
  return (
    <main className="mx-auto max-w-[720px] space-y-4 p-4">
      <div className="flex flex-wrap gap-4">
        <button type="button" onClick={() => setOpen(!open)}>
          {open ? 'Close lesson' : 'Reopen lesson'}
        </button>
        <button type="button" onClick={() => setReaderRevision(readerRevision + 1)}>
          Refresh reader
        </button>
        <output aria-label="Reader revision">{readerRevision}</output>
      </div>
      {open ? (
        <>
          {photography === 'reader' && (
            <GeneratedVisualFrame
              className=""
              title="Sfera e ombra sul piano blu"
              projectId={projectId}
              visual={{
                ...visual,
                id: 'sunburst-crop',
                slotId: 'sunburst-crop',
                title: 'Sfera e ombra sul piano blu',
                render: { kind: 'image', asset, provenance: sunburst },
              }}
            />
          )}
          <GeneratedVisualFrame
            className=""
            title={scene.title}
            projectId={projectId}
            isDarkMode={dark}
            visual={readerRevision ? { ...visualContent, id } : visual}
          />
          <ResolvedPdfImage
            alt="Persisted PDF figure"
            className="max-w-48"
            projectId={projectId}
            image={{
              id: 'pdf-figure',
              asset: { ...asset },
              intrinsicWidth: WIDTH,
              intrinsicHeight: HEIGHT,
              sourceOrder: 0,
              textBefore: '',
              textAfter: '',
            }}
          />
          {options.has('raster') ? (
            <GeneratedVisualFrame
              className=""
              title="Standard lesson diagram"
              projectId={projectId}
              visual={{
                ...visual,
                id: 'standard-visual',
                slotId: 'standard-visual',
                altText: 'Standard lesson diagram',
                render: {
                  asset,
                  kind: 'image',
                  provenance: readerRevision
                    ? { kind: 'commons', ...commonsCredit }
                    : { kind: 'generated', provider: 'openrouter', model: 'example/image-model' },
                },
              }}
            />
          ) : null}
        </>
      ) : null}
    </main>
  );
}

async function start() {
  Object.assign(globalThis, {
    __NOUS_RUNTIME_CONFIG__: { authMode: 'supabase', backendUrl: location.origin },
  });
  saveSupabaseSession({ accessToken: token, user: { id: 'synthetic-user' } });
  document.documentElement.classList.toggle(
    'dark',
    new URLSearchParams(location.search).has('dark')
  );
  const { dataUrl, asset } = await syntheticAsset();
  const fixture = document.querySelector<HTMLElement>('#root');
  if (!fixture) throw new Error('Expected the fixture root');
  fixture.dataset.image = dataUrl;
  createRoot(fixture).render(<Lesson asset={asset} />);
}

void start();
