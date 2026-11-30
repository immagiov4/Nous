import { type LessonPlaybackBlock, segmentLessonPlayback } from '@shared/playback/lessonPlayback';
import type { LessonScene } from '@shared/playback/lessonScene';
import { createRoot } from 'react-dom/client';
import { LessonSceneVisual } from '../../components/shared/lessonScene/LessonSceneVisual';
import LessonPlaybackStage from '../../components/workspace/playback/LessonPlaybackStage';
import type { WorkspaceReaderContentModel } from '../../components/workspace/shell/types';
import '../../styles/app.css';

export function renderPhoneVisualCards() {
  const params = new URLSearchParams(location.search);
  const kind = params.get('case') || 'steps';
  const base: LessonScene = {
    type: 'steps',
    title: 'Un percorso in tre passi',
    body: '',
    quote: '',
    note: '',
    groups: [],
    items: [
      {
        label: 'Osserva il problema',
        detail: 'Una persona riconosce una situazione che richiede aiuto.',
        icon: 'eye',
      },
      {
        label: 'Scegli una persona',
        detail: 'La richiesta indica chi può intervenire.',
        icon: 'user',
      },
      {
        label: 'Indica una azione',
        detail: 'Il compito è chiaro per tutte le persone presenti.',
        icon: 'check',
      },
    ],
  };
  const scenes: Record<string, LessonScene> = {
    sequence: {
      ...base,
      type: 'sequence',
      title: 'Dipendenze tra servizi',
      items: [],
      note: 'Le frecce descrivono un modello concettuale.',
      diagram: {
        nodes: [
          { id: 'client', label: 'Client', kind: 'start' },
          { id: 'directory', label: 'Directory', kind: 'step' },
          { id: 'service', label: 'Servizio', kind: 'end' },
        ],
        edges: [
          { from: 'client', to: 'directory', label: 'ricerca', kind: 'call', evidence: 'ricerca' },
          {
            from: 'directory',
            to: 'client',
            label: 'risposta',
            kind: 'return',
            evidence: 'risposta',
          },
          {
            from: 'client',
            to: 'service',
            label: 'richiesta',
            kind: 'call',
            evidence: 'richiesta',
          },
        ],
      },
    },
    decision: {
      ...base,
      type: 'decision',
      title: 'Quando la conclusione regge?',
      body: 'Le ragioni sostengono la conclusione?',
      items: [],
      groups: [
        { label: 'Ragioni verificabili', items: ['Prove pertinenti'], icons: ['check'] },
        { label: 'Ragioni insufficienti', items: ['Sola apparenza'], icons: ['eye'] },
      ],
    },
    steps: params.has('transition')
      ? {
          ...base,
          items: base.items.map(item => ({ ...item, detail: `${item.detail} ${item.detail}` })),
        }
      : base,
    comparison: {
      ...base,
      type: 'comparison',
      title: 'Due modi per chiedere aiuto',
      items: [],
      groups: [
        {
          label: 'Richiesta generica',
          items: ['Destinatario incerto', 'Compito incerto'],
          icons: ['user', 'help'],
          verdict: 'avoid',
        },
        {
          label: 'Richiesta efficace',
          items: ['Destinatario preciso', 'Compito preciso'],
          icons: ['user', 'check'],
          verdict: 'prefer',
        },
      ],
    },
    bars: {
      ...base,
      type: 'bars',
      title: 'Restituzioni per gruppo',
      items: [
        { label: 'Persona della maggioranza', detail: '', icon: '', value: 70 },
        { label: 'Persona percepita straniera', detail: '', icon: '', value: 33 },
      ],
    },
    math: {
      ...base,
      type: 'matrix',
      title: 'Rete neurale in forma matriciale',
      items: [],
      criteria: ['Ingresso', 'Uscita'],
      groups: [
        {
          label: 'Vettori',
          icons: [],
          items: [String.raw`$\mathbf{x}$`, String.raw`$\mathbf{h}=\mathbf{\Omega}\mathbf{x}$`],
        },
        {
          label: 'Parametri',
          icons: [],
          items: [String.raw`$\omega_{11}$`, String.raw`$\mathbf{b}$`],
        },
      ],
    },
    prices: {
      ...base,
      type: 'definition',
      title: '$5 today and $10 tomorrow',
      body: 'Budget: $15 now and $20 later.',
      items: [
        { label: '$25 today and $30 tomorrow', detail: 'Formula: $5 + 10$ and $x^2$.', icon: '' },
      ],
    },
    dense: {
      ...base,
      type: 'bars',
      title: 'Sei gruppi a confronto',
      items: Array.from({ length: 6 }, (_, index) => ({
        label: `Persona del gruppo numero ${index + 1}`,
        detail: '',
        icon: '',
        value: 20 + index * 10,
      })),
    },
    missing: {
      ...base,
      type: 'definition',
      title: 'Una scena disponibile',
      items: [base.items[0]],
    },
  };
  let markdown =
    kind === 'missing'
      ? "In una situazione ambigua, le persone osservano gli altri prima di intervenire. Quando nessuno agisce, la calma apparente può rafforzare l'incertezza.\n\n{{PDF_IMAGE:fixture-image|alt=Figura di esempio|caption=Una figura}}"
      : 'La spiegazione descrive gli elementi della figura e le loro relazioni.';
  if (params.has('transition')) markdown = `# Passaggio sintetico\n\n${markdown.repeat(12)}`;
  let sources = [
    {
      type: 'markdown' as const,
      markdown,
    },
  ];
  const sourceBlock = segmentLessonPlayback(sources)[0];
  let block: LessonPlaybackBlock = {
    ...sourceBlock,
    visuals:
      kind === 'missing'
        ? [{ kind: 'markdown', markdown: markdown.slice(markdown.indexOf('{{')) }]
        : [{ kind: 'scene', scene: scenes[kind] }],
    prepared: {
      ...(params.has('historical') ? {} : { scene: scenes[kind] }),
      motion: [
        {
          effect: 'focus',
          targets: [kind === 'comparison' ? 'group:0' : 'item:0'],
          quote: sourceBlock.speech,
        },
      ],
    },
  };
  const root = document.getElementById('root');
  if (!root) throw new Error('Fixture root must exist');
  if (params.has('reader')) {
    const dark = params.has('dark');
    document.documentElement.classList.toggle('dark', dark);
    createRoot(root).render(<LessonSceneVisual scene={scenes[kind]} isDarkMode={dark} />);
    return;
  }
  document.documentElement.style.cssText =
    '--bg-paper:#fdfbf7;--bg-surface:#fff;--ink-primary:#1f1f1f;--ink-secondary:#4a4a4a;--border-subtle:#e5e7eb';
  const playbackRoot = createRoot(root);
  const clockStart = performance.now();
  const render = () =>
    playbackRoot.render(
      <div style={{ height: '100dvh', display: 'flex' }}>
        <LessonPlaybackStage
          block={block}
          duration={30}
          time={15}
          readTime={
            params.has('clock') ? () => 15 + (performance.now() - clockStart) / 1000 : undefined
          }
          content={
            {
              isDarkMode: false,
              sectionContentBlocks: sources,
              activeSectionAssetsById: params.has('asset')
                ? {
                    'fixture-image': {
                      id: 'fixture-image',
                      dataUrl:
                        params.get('asset') === 'broken'
                          ? 'data:image/png;base64,broken'
                          : 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="180" height="120"%3E%3Crect width="180" height="120" fill="%23a25031"/%3E%3C/svg%3E',
                    },
                  }
                : {},
            } as unknown as WorkspaceReaderContentModel
          }
        />
      </div>
    );
  render();
  if (params.has('transition'))
    addEventListener('playback-next', () => {
      sources = [{ type: 'markdown', markdown: '# Passaggio sintetico\n\nUna breve spiegazione.' }];
      const next = segmentLessonPlayback(sources)[0];
      block = {
        ...block,
        ...next,
        prepared: {
          scene: scenes[kind],
          motion: [{ effect: 'focus', targets: ['item:0'], quote: next.speech }],
        },
      };
      render();
    });
}
