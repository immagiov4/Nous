import {
  MAX_ARTIFACT_REVIEW_ROUNDS,
  type ModelProfile,
  type ModelProfileCatalog,
  type TextModelTarget,
} from '@shared/account/modelProfiles';
import {
  ArrowDown,
  ArrowRight,
  AudioLines,
  BookOpen,
  CheckCircle2,
  ClipboardCheck,
  GraduationCap,
  Image,
  Layers,
  MessageSquareText,
  Mic,
  Pencil,
  Search,
  Shapes,
  Sparkles,
  TrendingUp,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { translateUiMessage as t } from '../../i18n/uiMessages.ts';
import {
  MediaWorkflowNode,
  type ModelNodeLabel,
  modelSelectClass,
  TextWorkflowNode,
} from './ModelWorkflowNode.tsx';
import type { ModelWorkflowTab } from './ModelWorkflowTabs.tsx';

type TextNode = keyof ModelProfile['lesson'] | keyof ModelProfile['text'];
const studioSelectionNode: ModelNodeLabel = {
  id: 'studioSelection',
  name: () => t('Scelta studio'),
  description: () =>
    t(
      'Decide quale tipo di visualizzazione guidata usare quando una scena può essere animata passo dopo passo.'
    ),
  icon: Shapes,
};
const textNodes: Record<TextNode, Omit<ModelNodeLabel, 'id'>> = {
  research: {
    name: () => t('Ricerca fonti'),
    description: () =>
      t(
        'Controlla cosa manca nei tuoi materiali e cerca integrazioni o fonti esterne prima di scrivere la lezione.'
      ),
    icon: Search,
  },
  lesson: {
    name: () => t('Selezione evidenze'),
    description: () =>
      t(
        'Sceglie gli estratti più rilevanti dalle fonti raccolte per basare la lezione solo su informazioni verificate.'
      ),
    icon: Layers,
  },
  draftLesson: {
    name: () => t('Stesura lezione'),
    description: () =>
      t(
        'Scrive la prima versione completa della lezione seguendo il piano del corso e le tue preferenze di studio.'
      ),
    icon: Pencil,
    highlighted: true,
  },
  reviewLesson: {
    name: () => t('Revisione e verifica'),
    description: () =>
      t(
        "Rilegge la bozza, controlla l'accuratezza rispetto alle fonti e migliora chiarezza e struttura prima di salvare."
      ),
    icon: CheckCircle2,
  },
  learningAids: {
    name: () => t('Ausili studio'),
    description: () =>
      t(
        'Genera riepiloghi, domande di verifica e supporti per ripassare i concetti chiave della lezione.'
      ),
    icon: BookOpen,
  },
  artifact: {
    name: () => t('Artefatti visivi'),
    description: () =>
      t(
        'Crea diagrammi e schemi statici per visualizzare i passaggi o le relazioni più importanti della lezione.'
      ),
    icon: Image,
  },
  artifactInteractive: {
    name: () => t('Artefatti interattivi'),
    description: () =>
      t('Costruisce esempi e simulazioni interattive da esplorare direttamente dentro la lezione.'),
    icon: Shapes,
  },
  course: {
    name: () => t('Pianificazione corso'),
    description: () =>
      t(
        "Organizza l'indice del corso, suddivide gli argomenti in lezioni e abbina le fonti a ogni sezione."
      ),
    icon: GraduationCap,
  },
  progress: {
    name: () => t('Progressi'),
    description: () =>
      t(
        'Analizza il tuo avanzamento nel corso e sintetizza cosa hai consolidato o conviene ripassare.'
      ),
    icon: TrendingUp,
  },
  context: {
    name: () => t('Chat contestuale'),
    description: () =>
      t(
        'Risponde alle domande che fai durante la lettura o nella chat della libreria usando il contesto del corso.'
      ),
    icon: MessageSquareText,
  },
  assessment: {
    name: () => t('Valutazione'),
    description: () =>
      t(
        'Valuta le tue risposte agli esercizi e prepara un feedback mirato su errori e punti da chiarire.'
      ),
    icon: ClipboardCheck,
  },
  playbackPreparation: {
    name: () => t('Preparazione ascolto'),
    description: () =>
      t(
        "Trasforma formule e codice in testo naturale da leggere ad alta voce durante l'ascolto della lezione."
      ),
    icon: AudioLines,
  },
  scene: {
    name: () => t('Scene'),
    description: () =>
      t(
        'Disegna le schede visive animate che accompagnano la voce sulla destra durante il playback.'
      ),
    icon: Image,
  },
  sceneIcon: {
    name: () => t('Scelta icone'),
    description: () =>
      t('Sceglie le icone più adatte ai concetti mostrati nelle schede visive del playback.'),
    icon: Sparkles,
  },
};

const Arrow = () => (
  <div
    aria-hidden="true"
    className="grid place-items-center self-center text-stone-400 dark:text-zinc-500"
  >
    <ArrowRight size={19} className="hidden lg:block" />
    <ArrowDown size={19} className="lg:hidden" />
  </div>
);

function ReviewControls({
  review,
  onChange,
}: Readonly<{
  review: ModelProfile['visualReview'];
  onChange: (next: ModelProfile['visualReview']) => void;
}>) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-stone-100 pt-3 text-xs text-stone-700 dark:border-zinc-800 dark:text-zinc-300">
      <label className="inline-flex items-center gap-2">
        <input
          type="checkbox"
          checked={review.enabled}
          onChange={event => onChange({ ...review, enabled: event.target.checked })}
          className="accent-orange-600"
        />
        {t('Revisione visiva artefatti')}
      </label>
      <label className="inline-flex items-center gap-2">
        {t('Cicli massimi')}
        <select
          disabled={!review.enabled}
          value={review.maxRounds}
          className={modelSelectClass}
          onChange={event => onChange({ ...review, maxRounds: Number(event.target.value) })}
        >
          {Array.from({ length: MAX_ARTIFACT_REVIEW_ROUNDS }, (_, index) => index + 1).map(
            rounds => (
              <option key={rounds}>{rounds}</option>
            )
          )}
        </select>
      </label>
    </div>
  );
}

function LessonGraph({ render }: Readonly<{ render: (node: TextNode) => ReactNode }>) {
  return (
    <div className="grid gap-2.5 lg:gap-2">
      <div className="grid items-stretch gap-2.5 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto_minmax(0,1fr)]">
        {render('research')}
        <Arrow />
        {render('lesson')}
        <Arrow />
        {render('draftLesson')}
      </div>
      <div
        aria-hidden="true"
        className="mx-auto flex h-5 items-end justify-center text-stone-400 lg:hidden"
      >
        <ArrowDown size={19} />
      </div>
      <div aria-hidden="true" className="hidden px-[16%] lg:block">
        <div className="h-4 rounded-br-xl border-b border-r border-stone-300 dark:border-zinc-600" />
        <div className="relative h-5 rounded-tl-xl border-l border-stone-300 dark:border-zinc-600">
          <ArrowDown
            size={15}
            className="absolute -bottom-1.5 -left-[8px] text-stone-400 dark:text-zinc-500"
          />
        </div>
      </div>
      <div className="grid items-start gap-2.5 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,2fr)]">
        {render('reviewLesson')}
        <div className="lg:pt-12">
          <Arrow />
        </div>
        <div className="grid min-w-0 gap-3">
          {render('learningAids')}
          <div className="grid min-w-0 gap-3 lg:grid-cols-2">
            {render('artifact')}
            {render('artifactInteractive')}
          </div>
        </div>
      </div>
    </div>
  );
}

const mediaNodes: ReadonlyArray<{
  id: 'image' | 'tts' | 'voice' | 'embedding';
  name: () => string;
  description: () => string;
  icon: typeof Image;
}> = [
  {
    id: 'image',
    name: () => t('Immagini'),
    description: () => t('Genera le immagini e le copertine illustrate per corsi e lezioni.'),
    icon: Image,
  },
  {
    id: 'tts',
    name: () => t('TTS'),
    description: () =>
      t("Modello di sintesi vocale che trasforma il testo preparato nell'audio della lezione."),
    icon: AudioLines,
  },
  {
    id: 'voice',
    name: () => t('Voce'),
    description: () => t('Timbro della voce usato per leggere ad alta voce le lezioni.'),
    icon: Mic,
  },
  {
    id: 'embedding',
    name: () => t('Embedding'),
    description: () => t('Calcola i vettori per cercare rapidamente icone e contenuti simili.'),
    icon: Sparkles,
  },
];

export function ModelWorkflowGraph({
  tab,
  profile,
  catalog,
  onChange,
}: Readonly<{
  tab: Exclude<ModelWorkflowTab, 'codex'>;
  profile: ModelProfile;
  catalog: ModelProfileCatalog;
  onChange: (profile: ModelProfile) => void;
}>) {
  const lessonModel = (id: TextNode): id is keyof ModelProfile['lesson'] =>
    id === 'draftLesson' || id === 'reviewLesson' || id === 'learningAids';
  const changeText = (id: TextNode, target: TextModelTarget) =>
    onChange(
      lessonModel(id)
        ? { ...profile, lesson: { ...profile.lesson, [id]: target } }
        : { ...profile, text: { ...profile.text, [id]: target } }
    );
  const render = (id: TextNode) => (
    <TextWorkflowNode
      key={id}
      node={{ id: id === 'lesson' ? 'selectLessonEvidence' : id, ...textNodes[id] }}
      target={lessonModel(id) ? profile.lesson[id] : profile.text[id]}
      catalog={catalog}
      onChange={target => changeText(id, target)}
    >
      {id === 'artifact' && (
        <ReviewControls
          review={profile.visualReview}
          onChange={visualReview => onChange({ ...profile, visualReview })}
        />
      )}
    </TextWorkflowNode>
  );

  if (tab === 'lesson') return <LessonGraph render={render} />;
  if (tab === 'course')
    return (
      <div className="grid gap-3 sm:grid-cols-2">
        {render('course')}
        {render('progress')}
      </div>
    );
  if (tab === 'chat')
    return (
      <div className="grid gap-3 sm:grid-cols-2">
        {render('context')}
        {render('assessment')}
      </div>
    );
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {render('playbackPreparation')}
      {render('scene')}
      {render('sceneIcon')}
      <TextWorkflowNode
        node={studioSelectionNode}
        target={profile.studioSelection}
        catalog={catalog}
        onChange={studioSelection => onChange({ ...profile, studioSelection })}
      />
      {mediaNodes.map(node => {
        const id = node.id;
        return (
          <MediaWorkflowNode
            key={id}
            node={node}
            target={id === 'voice' ? { provider: 'openrouter', model: profile.voice } : profile[id]}
            ids={id === 'voice' ? catalog.voices : catalog[id].map(model => model.id)}
            openaiIds={id === 'image' ? catalog.openaiImage.map(model => model.id) : undefined}
            codexIds={
              id === 'image'
                ? catalog.codex
                    .filter(
                      model =>
                        model.supportedReasoningEfforts.includes('low') &&
                        Boolean(model.supportsFast)
                    )
                    .map(model => model.model)
                : undefined
            }
            onChange={next => {
              if (id === 'image') onChange({ ...profile, image: next });
              else if (id === 'voice') onChange({ ...profile, voice: next.model });
              else if (next.provider === 'openrouter') onChange({ ...profile, [id]: next });
            }}
          />
        );
      })}
    </div>
  );
}
