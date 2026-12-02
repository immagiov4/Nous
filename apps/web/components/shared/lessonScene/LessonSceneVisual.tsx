import {
  hasConflictingLessonSceneClosingText,
  isAnimatedLessonScene,
  isQuickLessonScene,
  isRetiredLessonScene,
  LESSON_SCENE_RELATION_SYMBOLS,
  type LessonScene,
} from '@shared/playback/lessonScene';
import { useContext } from 'react';

import { translateUiMessage as t } from '../../../i18n/uiMessages.ts';
import type { ReadSceneAnimationFrame } from './AnimatedScene.tsx';
import { type SceneRenderContext, treeSharesTitle } from './lessonSceneRendering.tsx';
import { SceneIcon, ScenePrototypeContext } from './SceneIcon.tsx';
import { SceneText } from './SceneText.tsx';
import { SCENE_RENDERERS } from './sceneRenderers.tsx';
import './lessonScene.css';

/** Prototype lesson layouts: the web renderer map follows the shared scene catalog. */

const normalizedQuestion = (text: string) =>
  text.normalize('NFKC').trim().replaceAll(/\s+/gu, ' ').toLowerCase();

const hasDuplicateDecisionIntro = (scene: LessonScene) =>
  scene.type === 'decision' &&
  normalizedQuestion(scene.body) === normalizedQuestion(scene.quote || scene.body);

const SceneContent = (
  props: Pick<
    SceneRenderContext,
    'scene' | 'isDarkMode' | 'readFrame' | 'playback' | 'tableKeyboardAccess' | 'projectId'
  >
) =>
  SCENE_RENDERERS[props.scene.type as Exclude<LessonScene['type'], 'quote'>]({
    ...props,
    prototype: useContext(ScenePrototypeContext),
    labels: { comparison: t('confronto'), criterion: t('Criterio'), becomes: t('diventa') },
    relationSymbols: LESSON_SCENE_RELATION_SYMBOLS,
  });

const SceneHeader = ({ scene }: { readonly scene: LessonScene }) => {
  if (scene.type === 'network' || scene.type === 'hierarchy' || treeSharesTitle(scene)) return null;
  const showIntro = scene.body && !hasDuplicateDecisionIntro(scene);
  return (
    <header>
      {scene.title ? (
        <h2>
          <SceneText>{scene.title}</SceneText>
        </h2>
      ) : null}
      {showIntro ? (
        <p className={isAnimatedLessonScene(scene) ? undefined : 'scene-intro'}>
          <SceneText>{scene.body}</SceneText>
        </p>
      ) : null}
    </header>
  );
};

export const LessonSceneVisual = ({
  className = '',
  isDarkMode = false,
  scene,
  readAnimationFrame,
  projectId,
  variant = 'card',
}: {
  readonly className?: string;
  readonly isDarkMode?: boolean;
  readonly scene: LessonScene;
  readonly projectId?: string | null;
  readonly readAnimationFrame?: ReadSceneAnimationFrame;
  readonly variant?: 'card' | 'bare' | 'thumbnail';
}) => {
  if (isRetiredLessonScene(scene)) return null;
  const variantClass = variant === 'card' ? '' : `lesson-scene-${variant}`;
  return (
    <figure
      className={`lesson-scene ${variantClass} ${isAnimatedLessonScene(scene) ? 'lesson-scene-animated' : ''} ${className}`}
      data-nous-speech="ignore"
      inert={variant === 'thumbnail'}
    >
      <ScenePrototypeContext.Provider value={variant === 'bare' || isAnimatedLessonScene(scene)}>
        <article
          className={`scene type-${scene.type}${isAnimatedLessonScene(scene) ? ' interaction-card' : ''}${isQuickLessonScene(scene) ? ' quick-scene' : ''}`}
        >
          <SceneHeader scene={scene} />
          {isAnimatedLessonScene(scene) ? (
            <SceneContent
              playback={variant === 'bare'}
              tableKeyboardAccess={variant === 'card'}
              isDarkMode={isDarkMode}
              scene={scene}
              readFrame={readAnimationFrame}
              projectId={projectId}
            />
          ) : (
            <div className="visual-content">
              <SceneContent
                playback={variant === 'bare'}
                tableKeyboardAccess={variant === 'card'}
                isDarkMode={isDarkMode}
                scene={scene}
                readFrame={readAnimationFrame}
                projectId={projectId}
              />
            </div>
          )}
          {/* The reader omits conflicting closing text; the player follows the laboratory scene. */}
          {scene.quote.trim() &&
          scene.type !== 'decision' &&
          (variant === 'bare' || !hasConflictingLessonSceneClosingText(scene)) ? (
            <aside aria-label={t('Domanda')} className="scene-note scenario-question">
              <SceneIcon name="help-circle" />
              <p>
                <SceneText>{scene.quote}</SceneText>
              </p>
            </aside>
          ) : null}
          {scene.note.trim() &&
          (variant === 'bare' || !hasConflictingLessonSceneClosingText(scene)) ? (
            <aside aria-label={t('Nota')} className="scene-note">
              <SceneIcon name="info-circle" />
              <p>
                <SceneText>{scene.note}</SceneText>
              </p>
            </aside>
          ) : null}
        </article>
      </ScenePrototypeContext.Provider>
    </figure>
  );
};
