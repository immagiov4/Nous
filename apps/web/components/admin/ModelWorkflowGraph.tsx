import {
  MAX_ARTIFACT_REVIEW_ROUNDS,
  type ModelProfile,
  type ModelProfileCatalog,
  type TextModelTarget,
} from '@shared/modelProfiles';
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
const studioSelectionNode = { id: 'studioSelection', name: 'Scelta studio', icon: Shapes } as const;
const textNodes: Record<TextNode, Omit<ModelNodeLabel, 'id'>> = {
  research: { name: 'Ricerca fonti', icon: Search },
  lesson: { name: 'Selezione evidenze', icon: Layers },
  draftLesson: { name: 'Stesura lezione', icon: Pencil },
  reviewLesson: { name: 'Revisione e verifica', icon: CheckCircle2 },
  learningAids: { name: 'Ausili studio', icon: BookOpen },
  artifact: { name: 'Artefatti visivi', icon: Image },
  artifactInteractive: { name: 'Artefatti interattivi', icon: Shapes },
  course: { name: 'Pianificazione corso', icon: GraduationCap },
  progress: { name: 'Progressi', icon: TrendingUp },
  context: { name: 'Chat contestuale', icon: MessageSquareText },
  assessment: { name: 'Valutazione', icon: ClipboardCheck },
  playbackPreparation: { name: 'Preparazione ascolto', icon: AudioLines },
  scene: { name: 'Scene', icon: Image },
  sceneIcon: { name: 'Scelta icone', icon: Sparkles },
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
}: {
  review: ModelProfile['visualReview'];
  onChange: (next: ModelProfile['visualReview']) => void;
}) {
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

function LessonGraph({ render }: { render: (node: TextNode) => ReactNode }) {
  return (
    <div className="grid gap-2.5 lg:gap-3">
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
      <div
        aria-hidden="true"
        className="mx-[16.5%] hidden h-9 border-x border-stone-300 dark:border-zinc-600 lg:block"
      >
        <div className="mt-4 border-t border-stone-300 dark:border-zinc-600" />
      </div>
      <div className="grid items-center gap-2.5 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,2fr)]">
        {render('reviewLesson')}
        <Arrow />
        <div className="grid min-w-0 gap-3 lg:grid-cols-2">
          {render('learningAids')}
          {render('artifact')}
        </div>
      </div>
      <div className="lg:w-1/2">{render('artifactInteractive')}</div>
    </div>
  );
}

const mediaNodes = [
  { id: 'image', name: 'Immagini', icon: Image },
  { id: 'tts', name: 'TTS', icon: AudioLines },
  { id: 'voice', name: 'Voce', icon: Mic },
  { id: 'embedding', name: 'Embedding', icon: Sparkles },
] as const;

export function ModelWorkflowGraph({
  tab,
  profile,
  catalog,
  onChange,
}: {
  tab: Exclude<ModelWorkflowTab, 'codex'>;
  profile: ModelProfile;
  catalog: ModelProfileCatalog;
  onChange: (profile: ModelProfile) => void;
}) {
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
            codexIds={id === 'image' ? catalog.codex.map(model => model.model) : undefined}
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
