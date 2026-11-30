import { NEUTRAL_DIAGRAM_ICON } from '@shared/lessonStudios/geometryStudioSpec';
import type { LessonScene, LessonSceneIconSlot } from '@shared/playback/lessonScene';
import { INTERNAL_FAST_TASK_INSTRUCTION } from '@shared/text/aiPromptInstructions';
import * as z from 'zod';

import type { GlobalModelConfig } from '../../config/modelConfig.js';
import { toWorkflowErrorDiagnostic } from '../../workflows/diagnostics/workflowErrorDiagnostics.js';
import { currentWorkflowAiCallAttribution } from '../../workflows/shared/modelExchanges.js';
import { generateStructuredOutput } from '../providers/structuredGeneration.js';
import {
  describeTablerIcon,
  embedTexts,
  loadIconIndex,
  nearestIcons,
  type TablerIcon,
} from './lessonSceneIcons.js';

/**
 * Approved icon preselection (issue #242): four queries per entry (object, action, and concept
 * phrases plus the entry text), the 12 nearest icons for each, at most 48 unique candidates; the
 * chooser sees each candidate's category and tags and may not reuse an icon for different meanings.
 */
const CANDIDATES_PER_QUERY = 12;
const MAX_CHOICE_ATTEMPTS = 3;
// Catalog visuals have required icon slots in their saved format.
const FALLBACK_ICON = NEUTRAL_DIAGRAM_ICON;

export interface SceneIconQueries {
  readonly action: string;
  readonly concept: string;
  readonly object: string;
}

export interface SceneIconEntry {
  readonly queries: SceneIconQueries;
  readonly slot: LessonSceneIconSlot;
  readonly text: string;
}

interface IconSearchEntry {
  readonly id: string;
  readonly queries: readonly string[];
  readonly text: string;
}

interface CandidateEntry extends IconSearchEntry {
  readonly candidates: readonly TablerIcon[];
}

const IconChoicesSchema = z.strictObject({
  // A blank concept would make every entry share one meaning and bypass distinct icons.
  choices: z.array(
    z.strictObject({ slot: z.string(), concept: z.string().trim().min(1), icon: z.string() })
  ),
});

type IconChoice = z.infer<typeof IconChoicesSchema>['choices'][number];

const { $schema: _dialect, ...ICON_CHOICE_SCHEMA } = z.toJSONSchema(IconChoicesSchema) as Record<
  string,
  unknown
>;

const ICON_POLICY = `Choose one icon for each scene entry, ONLY among that entry's candidates. The text in square brackets gives each candidate's category and tags: it states what the icon actually depicts. Discard candidates whose real meaning does not match the entry, even when the name looks close.
- Identify the subject and the action of each entry and prefer what a reader recognises visually with the least ambiguity. A relevant concrete object is often clearer than an abstract verb; a recognisable action beats an abstract concept. Never match an isolated word while ignoring the sentence.
- Then consider the whole scene: the same icon may repeat for the same meaning, but never use one icon for two entries with different meanings; prefer an equally clear alternative.
- When an entry negates or excludes something, depict the negation or absence, for example with a crossed-out "-off" variant, never the negated action.
- Prefer common symbols anyone recognises. Discard icons whose meaning requires knowing a technical name, such as specialised charts or programming terms, unless the entry is about that technical object.
- A check mark means done or correct: avoid it while the text still asks to verify. Do not use success or failure icons to hint at a quiz answer.
For each entry return {slot, concept, icon}: concept is the meaning in a few words, in the lesson language.`;

const slotId = (slot: LessonSceneIconSlot): string => {
  switch (slot.kind) {
    case 'item':
      return `items.${slot.item}`;
    case 'group':
      return `groups.${slot.group}.items.${slot.entry}`;
    case 'panel':
      return `panels.${slot.panel}.items.${slot.item}`;
    case 'group-icon':
      return `groups.${slot.group}.icon`;
    case 'center':
      return 'center';
  }
};

const untilAborted = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
};

const retrieveCandidates = async (input: IconSearch): Promise<CandidateEntry[]> => {
  const { config, entries, optional, signal } = input;
  // The index build is shared across scenes, so a cancelled scene stops waiting without
  // cancelling the build other scenes may need.
  const index = await untilAborted(loadIconIndex(config.embeddingModel), signal);
  const queries = entries.flatMap(entry => entry.queries);
  const vectors = await embedTexts(config.embeddingModel, queries, signal);
  let offset = 0;
  return entries.map(entry => {
    const own = vectors.slice(offset, offset + entry.queries.length);
    offset += entry.queries.length;
    const candidates = new Map<string, TablerIcon>();
    for (const vector of own) {
      for (const icon of nearestIcons(index, vector, CANDIDATES_PER_QUERY)) {
        if (optional && icon.name === NEUTRAL_DIAGRAM_ICON) continue;
        candidates.set(icon.name, icon);
      }
    }
    return { ...entry, candidates: [...candidates.values()] };
  });
};

const requestChoices = async (
  input: Omit<IconSearch, 'entries'> & {
    entries: readonly CandidateEntry[];
    feedback: string;
  }
): Promise<IconChoice[]> => {
  const abstention = input.optional
    ? '\nIf no candidate clearly conveys the meaning of a diagram entry, return an empty icon string for it.'
    : '';
  const response = await generateStructuredOutput<unknown>({
    config: input.config,
    output: { name: 'lesson_scene_icons', schema: ICON_CHOICE_SCHEMA },
    prompt: `Scene: ${JSON.stringify(input.context)}
Entries and candidates: ${JSON.stringify(
      input.entries.map(entry => ({
        candidates: entry.candidates.map(describeTablerIcon),
        slot: entry.id,
        text: entry.text,
      }))
    )}${input.feedback}`,
    signal: input.signal,
    slot: 'sceneIcon',
    system: `${ICON_POLICY}${abstention}\n\n${INTERNAL_FAST_TASK_INSTRUCTION}`,
  });
  // A malformed answer chooses nothing, so every entry is reported as missing on the next attempt.
  return IconChoicesSchema.safeParse(response).data?.choices ?? [];
};

const normalizedConcept = (choice: IconChoice): string => choice.concept.trim().toLowerCase();

const reusedIcons = (choices: readonly IconChoice[]): string[] => [
  ...new Set(
    choices
      .filter(
        choice =>
          choice.icon &&
          choices.some(
            other =>
              other !== choice &&
              other.icon === choice.icon &&
              normalizedConcept(other) !== normalizedConcept(choice)
          )
      )
      .map(choice => choice.icon)
  ),
];

/**
 * Enforces distinct icons for distinct entries after the last attempt: an icon already given to
 * an earlier entry is absent from the result, like a missing choice.
 */
const withoutReusedIcons = (
  accepted: ReadonlyMap<string, IconChoice>,
  entries: readonly CandidateEntry[]
): Map<string, string> => {
  const conceptByIcon = new Map<string, string>();
  const distinct = new Map<string, string>();
  for (const entry of entries) {
    const choice = accepted.get(entry.id);
    if (!choice?.icon) continue;
    const owner = conceptByIcon.get(choice.icon);
    if (owner !== undefined && owner !== normalizedConcept(choice)) continue;
    conceptByIcon.set(choice.icon, normalizedConcept(choice));
    distinct.set(entry.id, choice.icon);
  }
  return distinct;
};

const applyIcons = (scene: LessonScene, icons: ReadonlyMap<string, string>): LessonScene => ({
  ...scene,
  groups: scene.groups.map((group, groupIndex) => ({
    ...group,
    ...(group.icon !== undefined
      ? { icon: icons.get(slotId({ group: groupIndex, kind: 'group-icon' })) ?? FALLBACK_ICON }
      : {}),
    icons: group.items.map(
      (_, entry) => icons.get(slotId({ entry, group: groupIndex, kind: 'group' })) ?? FALLBACK_ICON
    ),
  })),
  items: scene.items.map((item, index) => ({
    ...item,
    icon: icons.get(slotId({ item: index, kind: 'item' })) ?? FALLBACK_ICON,
  })),
  ...(scene.icon !== undefined ? { icon: icons.get('center') ?? FALLBACK_ICON } : {}),
  ...(scene.panels
    ? {
        panels: scene.panels.map((panel, panelIndex) => ({
          ...panel,
          items: panel.items.map((item, index) => ({
            ...item,
            icon:
              icons.get(slotId({ item: index, panel: panelIndex, kind: 'panel' })) ?? FALLBACK_ICON,
          })),
        })),
      }
    : {}),
});

interface IconChoiceInput {
  readonly config: GlobalModelConfig;
  readonly entries: readonly SceneIconEntry[];
  readonly scene: LessonScene;
  readonly signal: AbortSignal;
}

interface DiagramIconChoiceInput extends Pick<IconChoiceInput, 'config' | 'signal'> {
  readonly diagram: Pick<LessonScene, 'body' | 'title'>;
  readonly entries: readonly IconSearchEntry[];
}

interface IconSearch extends Pick<DiagramIconChoiceInput, 'config' | 'entries' | 'signal'> {
  readonly context: Pick<LessonScene, 'body' | 'title' | 'type'>;
  readonly optional: boolean;
}

function reportIconChoiceFailure(error: unknown) {
  console.warn('[lesson-scenes] Icon choice failed.', {
    decisionId: currentWorkflowAiCallAttribution()?.decisionId,
    cause: toWorkflowErrorDiagnostic(error, { includeContent: false }),
  });
}

/**
 * Approved attempt policy (issue #242 review): each attempt scores its missing slots plus icons
 * reused for different meanings; the lowest score wins, and a tie goes to the later attempt.
 */
const chooseIconsByAttempts = async (input: IconSearch): Promise<Map<string, string>> => {
  const entries = await retrieveCandidates(input);
  let feedback = '';
  let best = { accepted: new Map<string, IconChoice>(), score: Number.POSITIVE_INFINITY };
  for (let attempt = 1; attempt <= MAX_CHOICE_ATTEMPTS; attempt += 1) {
    const choices = await requestChoices({ ...input, entries, feedback }).catch(error => {
      if (!input.optional || !best.accepted.size || input.signal.aborted) throw error;
      reportIconChoiceFailure(error);
      return undefined;
    });
    if (!choices) break;
    const valid = choices.filter(choice =>
      entries.some(
        entry =>
          entry.id === choice.slot &&
          ((input.optional && choice.icon === '') ||
            entry.candidates.some(icon => icon.name === choice.icon))
      )
    );
    const accepted = new Map(valid.map(choice => [choice.slot, choice]));
    const missing = entries.filter(entry => !accepted.has(entry.id));
    const reused = reusedIcons(valid);
    const score = missing.length + reused.length;
    if (score <= best.score) best = { accepted, score };
    if (score === 0) break;
    feedback = [
      missing.length
        ? `\nThe previous answer missed or used icons outside the candidates for: ${missing.map(entry => entry.id).join(', ')}.`
        : '',
      reused.length
        ? `\nThe previous answer used the same icon for different meanings (${reused.join(', ')}): choose distinct alternatives.`
        : '',
    ].join('');
  }
  return withoutReusedIcons(best.accepted, entries);
};

/**
 * Diagram icons are optional and applied by entity ID. Catalog visuals retain their required
 * icon slots and the neutral fallback approved in issue #242.
 */
export function chooseLessonSceneIcons(input: IconChoiceInput): Promise<LessonScene>;
export function chooseLessonSceneIcons(
  input: DiagramIconChoiceInput
): Promise<ReadonlyMap<string, string>>;
export async function chooseLessonSceneIcons(input: IconChoiceInput | DiagramIconChoiceInput) {
  if ('diagram' in input) {
    return resolveIcons({
      ...input,
      context: { ...input.diagram, type: 'geometry' },
      optional: true,
    });
  }
  if (!input.entries.length) return input.scene;
  const { body, title, type } = input.scene;
  const entries = input.entries.map(({ queries, slot, text }) => ({
    id: slotId(slot),
    queries: [queries.object, queries.action, queries.concept, text],
    text,
  }));
  const icons = await resolveIcons({
    ...input,
    context: { body, title, type },
    entries,
    optional: false,
  });
  return applyIcons(input.scene, icons);
}

async function resolveIcons(input: IconSearch): Promise<ReadonlyMap<string, string>> {
  if (!input.entries.length) return new Map();
  try {
    return await chooseIconsByAttempts(input);
  } catch (error) {
    if (input.signal.aborted) throw error;
    reportIconChoiceFailure(error);
    return new Map();
  }
}
