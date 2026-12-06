<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [packages/shared-types/lessonPlayback.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlayback.ts)
- [apps/web/components/workspace/playback/LessonPlayer.tsx](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/web/components/workspace/playback/LessonPlayer.tsx)
- [apps/backend/src/projects/lessonPlayback.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/lessonPlayback.ts)
- [packages/shared-types/lessonPlaybackSchema.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlaybackSchema.ts)
- [apps/backend/tests/projects/lessonPlayback.test.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/tests/projects/lessonPlayback.test.ts)
- [apps/backend/src/services/lessonScenes/lessonSceneGeneration.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/services/lessonScenes/lessonSceneGeneration.ts)

</details>

# Interactive Lesson Playback

Interactive Lesson Playback turns authored course documents into synchronized, narrated learning experiences. It integrates text-to-speech (TTS), visual reasoning through diagrams and scenes, and interactive conversation to help students understand complex subjects through a coherent sequence of explanations.

The system segments lesson content into discrete playback blocks, mapping spoken text to specific source markdown ranges. It ensures visual elements like LaTeX formulas and Mermaid diagrams appear exactly when the narration refers to them.

Maintainer design decision (2026-11-15): mobile playback shows only lesson visuals; captions are hidden at viewport widths of 650 CSS pixels or less and excluded from visible and accessible text. Desktop playback retains captions; the `CaptionRows.browser.ts` browser proof checks both sides of this boundary while retaining a visible lesson visual.

Desktop captions present the complete paragraph at 50% opacity and fill each word to its normal colour, retaining full opacity after speech. Presentation leads the recording alignment by 600 ms of real playback time at every speed, with 100 ms smoothing when motion is enabled; paragraph start and explicit seek targets bound that lead, while scene cues retain their acoustic timing. Theme changes preserve progress and keep the currently spoken row in view. Automatic following waits until the spoken row reaches roughly 78% of the viewport, then returns it near the top in a 500 ms eased move; reduced motion uses immediate moves. Manual caption scrolling suspends following until the next paragraph.

## System Architecture

The playback system operates across the web workspace and the backend. The `LessonPlayer` component manages the UI state, audio playback, and visual transitions, while shared types define the contracts for content segmentation and synchronization.

```mermaid
graph TD
    A[Markdown Content] --> B[projectLessonPlayback]
    B --> C[LessonPlaybackBlock]
    C --> D[LessonPlayer Component]
    D --> E[Audio Service]
    D --> F[Visual Stage]
    D --> G[Interactive Assistant]
    C -.-> H[Cache Fingerprint]
```
This diagram shows the flow from raw markdown to the interactive player interface. Sources: [packages/shared-types/lessonPlayback.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlayback.ts), [apps/web/components/workspace/playback/LessonPlayer.tsx](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/web/components/workspace/playback/LessonPlayer.tsx)

### Key Architecture Components

| Component | Responsibility |
| :--- | :--- |
| `projectLessonPlayback` | Segments markdown and generated artifacts into narrated blocks. |
| `LessonPlayer` | Orchestrates audio, visual stage, and student follow-up questions. |
| `LessonPlaybackBlock` | Contains the speech text, visual metadata, and timing offsets for a segment. |
| `lessonPlaybackKey` | Generates a SHA-256 hash to invalidate stale audio when content changes. |

Sources: [packages/shared-types/lessonPlayback.ts:80-100](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlayback.ts#L80-L100), [apps/backend/src/projects/lessonPlayback.ts:57-73](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/lessonPlayback.ts#L57-L73)

## Content Segmentation and Projection

The system processes `PlaybackContentBlock` arrays to produce a `LessonPlayback`. This process involves identifying headings, extracting spoken text while omitting markdown syntax, and associating visual elements with the correct narrative context.

### Segmentation Logic
1.  **Markdown Analysis**: `analyzeMarkdown` scans text for headings, math ranges, and visual references.
2.  **Chunking**: `markdownChunks` groups text into heading, speech, or visual chunks based on structural boundaries.
3.  **Speech Projection**: `spokenText` removes markdown markers (like `**` or `_`) to create clean text for TTS, while `PlaybackTextSpan` objects maintain links back to the original UTF-16 source offsets.
4.  **Visual Attachment**: Standalone visuals ( Mermaid, tables, or generated images) attach to the narrated block that introduces them.

Sources: [packages/shared-types/lessonPlayback.ts:133-250](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlayback.ts#L133-L250), [packages/shared-types/lessonPlayback.ts:400-450](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlayback.ts#L400-L450)

```mermaid
sequenceDiagram
    participant P as Processor
    participant M as Markdown
    participant B as PlaybackBlock
    P->>M: analyzeMarkdown()
    M-->>P: identified headings & math
    P->>P: projectLessonPlayback()
    P->>B: Create Spoken Spans
    P->>B: Attach Visuals
    B-->>P: LessonPlayback object
```
The sequence depicts the transformation of raw content into structured playback blocks. Sources: [packages/shared-types/lessonPlayback.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlayback.ts)

## Visual Synchronization

Playback supports multiple visual kinds, including standard markdown, Mermaid diagrams, and complex "Lesson Scenes."

### Visual Types
- **Markdown**: Renders formatted text or LaTeX.
- **Mermaid**: Renders sequence diagrams or flowcharts using the `MermaidRenderCache`.
- **Generated Visuals**: Pre-computed images or HTML artifacts.
- **Lesson Scenes**: Abstract structures like comparisons, checklists, and hierarchies defined in the `LESSON_SCENE_CATALOG`.

The lesson player warms Mermaid's drawing engines before narration starts. If the optional warmup exceeds its deadline, narration can proceed and an unavailable diagram uses its existing fallback.

New list scenes use `concepts` for a plain list, a grid, roles with duties, or a main item with its details. A new `boundary` draft names what is inside and outside the same scope and quotes the words that show the difference. If the quote is missing or does not appear in the passage, the next attempt can use a plain list. The check confirms that the quote appears in the text. As with the old form, the model decides what the words mean. The reader outlines the inside group. Earlier workflows still ask for a named scope with a list of items and check which layout they can save. [Scene registry](../../../packages/shared-types/lessonSceneRegistry.ts) · [Scene generation](../../../apps/backend/src/services/lessonScenes/lessonSceneGeneration.ts) · [Scene renderer](../../../apps/web/components/shared/lessonScene/sceneRenderers.tsx) · [Workflow compatibility](../../../apps/backend/src/workflows/runtime/workflowRuntimeComposition.ts)

Sources: [packages/shared-types/lessonPlayback.ts:32-37](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlayback.ts#L32-L37), [apps/web/components/workspace/playback/LessonPlayer.tsx:78-100](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/web/components/workspace/playback/LessonPlayer.tsx#L78-L100)

### Spoken Math and Fenced Code
To ensure accurate narration of technical content:
- **Math**: The system Omits LaTeX formulas from initial projection until the model supplies a `spokenMath` pronunciation (e.g., "x squared" for `$x^2$`).
- **Fenced Code**: For ambiguous code blocks (marked `text` or `plaintext`), the system requires a decision to either treat it as "prose" for narration or "code" for display only.

Sources: [packages/shared-types/lessonPlayback.ts:795-815](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlayback.ts#L795-L815), [packages/shared-types/lessonPlaybackSchema.ts:168-180](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlaybackSchema.ts#L168-L180)

## Synchronization and Motion

The `LessonPlaybackBlock` contains a `prepared` field that defines `motion` events. These events trigger visual highlights or reveals synchronized with the narration.

```mermaid
classDiagram
    class LessonPlaybackBlock {
        +string speech
        +PlaybackTextSpan[] spans
        +PlaybackVisual[] visuals
        +PlaybackAudio[] audio
        +PreparedData prepared
    }
    class PreparedData {
        +PlaybackMotionEvent[] motion
        +LessonScene scene
        +SpokenMath[] spokenMath
    }
    class PlaybackMotionEvent {
        +string effect
        +string[] targets
        +string quote
    }
    LessonPlaybackBlock --> PreparedData
    PreparedData --> PlaybackMotionEvent
```
The class diagram illustrates how motion events are nested within the playback block structure. Sources: [packages/shared-types/lessonPlayback.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlayback.ts), [packages/shared-types/lessonPlaybackSchema.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlaybackSchema.ts)

`LessonPlaybackStage` delegates caption progress and acoustic scene cues to the shared timing owner in `captionTiming.ts`.

### Motion Events
- **Focus**: Highlights specific elements within a scene or diagram.
- **Reveal**: Gradually shows items as the narrator mentions them.
- **Targets**: Elements are targeted by stable IDs such as `node:id`, `edge:index`, or `group:index`.

Sources: [packages/shared-types/lessonPlayback.ts:44-75](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlayback.ts#L44-L75), [packages/shared-types/lessonPlaybackSchema.ts:50-70](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlaybackSchema.ts#L50-L70)

## Persistence and Reconciliation

The backend maintains the relationship between lesson content and generated playback data. Because TTS audio generation is expensive, the system uses a fingerprinting mechanism to reuse existing audio whenever possible.

### Cache Invalidation
The `lessonPlaybackKey` acts as a unique fingerprint. The system invalidates this key and drops the `playback` data if any of the following change:
- Main content blocks or lesson title/description.
- Projected speech text (affected by annotation changes).
- Hashes of referenced generated visuals.
- The `lastGenerationRunId`.

Sources: [apps/backend/src/projects/lessonPlayback.ts:57-75](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/lessonPlayback.ts#L57-L75), [apps/backend/tests/projects/lessonPlayback.test.ts:110-125](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/tests/projects/lessonPlayback.test.ts#L110-L125)

### Data Reconciliation
`reconcileLessonPlayback` ensures that client-side saves do not overwrite server-prepared playback data. The server remains the authority for preparing and storing narration blocks.

Sources: [apps/backend/src/projects/lessonPlayback.ts:111-135](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/lessonPlayback.ts#L111-L135)

## Playback Data Model

### LessonPlayback Schema
| Field | Type | Description |
| :--- | :--- | :--- |
| `version` | `1` | Schema version indicator. |
| `lessonKey` | `string(64)` | SHA-256 fingerprint of the lesson state. |
| `blocks` | `LessonPlaybackBlock[]` | Ordered segments of the lesson. |

### LessonPlaybackBlock Schema
| Field | Type | Description |
| :--- | :--- | :--- |
| `id` | `string` | Stable block identifier. |
| `heading` | `string` | The active heading text for the block. |
| `speech` | `string` | The full text to be spoken by TTS. |
| `audio` | `PlaybackAudio[]` | Reference to MP3 assets and word-level onsets. |
| `visuals` | `PlaybackVisual[]` | Visual elements visible during this block. |

Sources: [packages/shared-types/lessonPlaybackSchema.ts:127-160](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonPlaybackSchema.ts#L127-L160)

Course and Library archives keep bank panels selected during playback with their passage reference and annotation scene. On import, playback recovers the scene using the imported asset ID, even when the archive has discarded its recordings and playback cache.

## 👁️ Observability

The general diagram reader checks each narrated pose at the supported viewport sizes. Circle, curve, ray and arrow geometry comes from its stored specification. Drawings count crossings in stage coordinates and reject off-stage geometry before sampling strokes. A structured whiteboard must fit the measured wide reader stages as a whole. If a wide stage cannot arrange the board directly, the reader can enlarge a checked arrangement from another wide stage and keep its connections intact. At smaller sizes, the reader can follow each cue with a camera that keeps the named content, active connectors and their labels in view at a readable size. If the measured stage cannot show the board or all its cue frames, playback uses the catalog at that size. A clipped playback window shows earlier cues in their settled state and starts each remaining stroke at its cue. The plane and whiteboard forms are opt-in and use the same versioned diagram contract. New lessons and playback use structured whiteboards for simple relations. When an approved course-bank panel fits the narration, Image Annotate keeps the original asset reference. A self-evident panel can play as a static image with no beats or cues. Other panels can use narration-synced callouts for details that need them. The playback run and panel decision IDs link to the `[course-visual-bank] Panel alignment` event, where `annotationBeats` records zero for a static scene. The SVG image bounds expose camera progression within a fixed picture viewport. A visual refresh preserves the saved recording. [Course visual bank](02-p-lesson-gen.md#course-visual-bank)

Structured whiteboards show their title during the introduction. When aligned audio is available, each entity appears at its first spoken reference. An unnamed entity shares the cue of the closest named entity it belongs with. A connector can appear once both endpoints are visible. The title alone can stay on screen for up to six seconds. Generation estimates the opening and requests a repair if it exceeds the limit. In playback, a first reveal beyond the limit switches to the catalog. For a structured whiteboard, the catalog lists the saved display labels in their groups and puts the connections below them.

Whiteboard connectors keep their positions as other connectors appear. When space permits, parallel connectors use separate tracks and enter boxes at distinct points. Captions sit beside their own connector where the surrounding text and arrows leave room. Generation and playback use the same per-frame clearance checks.

New structured boards need a relation expressed by their boxes and regions. Selection logs `stage: structure` with the decision ID for a board that fails this check, such as a container with a single item and no other relation. Free drawings proceed through the geometry and timing checks to source review. Layout rejections record the first failing viewport.

Saved text-only boards and single-card boards with a callout keep their previous scale so the reader has room for their emphasis marks and callouts.

The lesson scene response schema exposes the selectable forms for the workflow version. A completed playback block records `scene.conceptLayout` for an explicit list layout. Scene generation diagnostics distinguish schema rejection from invalid content.

For a generated lesson image or an image embedded in an artifact, look up the run and node in `workflow_provider_effect_results` while the step is active. The image result records its staged asset ID, content hash, byte size, media type and dimensions. Provider usage is recorded separately from the image descriptor. The `[lesson-visual] Provider image ready.` log uses the same run and node IDs and shows whether that attempt called the provider or resumed from a saved result, including legacy base64 results. For an upload failure, the attempt error includes the `stage-assets` substage. A retry can reuse a saved reference once the provider result has been recorded.

On a catalog timeout, `[lesson-studio] catalog request timed out` records the cause (`transport` or `codex`), the request duration in milliseconds, and the decision ID and role when the request belongs to a studio decision. The reader can continue with narration and any existing source visual when the passage allows a text-only result.

When the workflow enables whiteboard value review, a box-and-link board shows meaningful group membership alongside relationships that cross those boundaries. A spatial drawing qualifies when position or geometry explains the teaching point. The review compares the actual drawing with an equivalent sentence and the available forms. The catalog handles simple flows, forks and convergences with a flowchart, hierarchies with trees, ordered steps with a guided path or numbered cards, and attribute comparisons with a comparison or matrix.

The decision ID connects the specialist claim, image fallback, proposal, review and catalog handoff. The `repeated-label` stage identifies the entity field that needs a distinct label before factual review. The `layout checked` and `layout rejected` events record the attempted layout and geometry results by viewport. They identify whether each measured stage can show the full board, use the cue camera, or needs the catalog. In playback, the browser's studio fallback diagnostic gives the actual viewport and reason if a board cannot run there.

Earlier workflow definitions use the original structural check. A plain exchange, an unbranched chain or an unconnected flat group goes to the catalog with reason `list-or-comparison`. The catalog uses numbered cards for two to six stages explicitly ordered in the source when that form is available.

The player reports each automatic audio underrun to the backend at the block boundary. The session, playback epoch and block index tie it to preparation requests even if a run was still being created when the audio ended. Requests carry the estimated time to the deadline, configured horizon and concurrency, and actual client queue wait. A null lead time means the player had no active deadline estimate. Negative lead time means the boundary already passed. The reported client stage helps distinguish server preparation from download, decode or visual work. A cached response records the decision with an empty run ID. The database keeps one decision per run and client boundary, or per cached response boundary, and one stall per client boundary. The scheduled database cleanup follows the existing 30-day project diagnostics retention. A browser that loses its connection can miss delivery. These records carry identifiers and measurements only.

Worker attempts keep their own eligibility and claim timestamps across retries. Attempt records break down narration, visuals with scene attempts and section counts, speech synthesis, encoding, asset staging, and the load, patch and write phases of project persistence. The current workflow records narration at `persist-block`. The optional visual run publishes at `persist-visuals` and shares the same active preparation for automatic and explicit visual requests. An absent provider or encoding stage can indicate reuse of a durable result. Speech synthesis cost is recorded as unknown. Text-model usage continues to report a cost when the provider supplies it. Resolved slot target keys support per-model queries, with an opaque identifier for the synthesis voice. Server cancellation requests record when cancellation was requested and any supplied cause. The attempt records show how long the interrupted work had already run. Pausing, seeking, or closing the reader only detaches its local wait. [Deployment diagnosis query](../../../docs/DEPLOYMENT.md#diagnose-lesson-playback-stalls)

The client exposes `nous.playback.preparation`, `nous.playback.passage` and `nous.playback.stall` User Timing measures. Read them in browser performance tools or with a `PerformanceObserver` for `measure` entries, inspecting each entry's `detail`. Their definitions live in [playbackTrace](../../../apps/web/utils/reader/playbackTrace.ts).

`preparation` separates queue time, server delivery, download and decode. Visuals can arrive after narration starts. Pausing, seeking, or closing can stop the player's local wait. Use the run ID when available to check whether preparation completed and saved a recording.

`passage` reports how early the recording was ready. `stall` records the stage and `runIdAtBoundary` when audio runs out, then reports the duration on resumption. The timeline retains the latest measure of each kind. Use a live observer to keep consecutive events.

Use `runId` to join browser measures to `workflow.run` and `workflow.attempt` for enqueue, claim, retry, and cancellation. On a ready passage or a resumed stall it identifies the last workflow the player waited on. That workflow may have released an existing recording, and an in-memory replay can retain its ID. A direct response without a workflow wait leaves it empty. The server logs `[lesson-playback] Preparation stage` with the run ID, attempt number, start time, duration and outcome for speech, audio, visuals and asset staging. The recording is playable as soon as its checkpoint is saved. Project revisions deliver prepared visuals for upcoming passages. A visual received during narration appears at its next spoken cue, or on a pause with no cue remaining. A visual that was cancelled or prepared for different narration can be absent while the saved recording plays.

Stage/viewport tests and the caption-row browser proof expose word opacity, theme continuity, seek boundaries and caption scroll position. Recorded renderer-versus-alignment measurements expose the presentation offset; they do not establish acoustic alignment accuracy or speaker-output latency.

Each preparation stage log includes `rssBytesBefore` and `rssBytesAfter` for resident process memory and `heapUsedBytesBefore` and `heapUsedBytesAfter` for the JavaScript heap. These samples contain no lesson content. Compare runs in the same backend process to see whether memory stays high after work settles. Overlapping stages share the same process, so a change between samples cannot attribute an allocation to one stage. A stage that never settles before the process exits cannot emit its final sample.

[Workflow state](../../../apps/backend/src/routes/workflow/workflows.ts) exposes preparation and alignment progress and failures. The [alignment workflow](../../../apps/backend/src/workflows/recordingAlignment.ts) also warns when alignment fails and stores a failed alignment result while retaining estimated timing. [Hook-and-stage integration tests](../../../apps/web/tests/hooks/reader/useLessonPlaybackAudio.integration.test.tsx) cover playback startup and audio-session failures. A playable recording can therefore still use estimated cues; successful preparation alone does not establish audible pronunciation quality or accurate synchronization.

Stage and audio-hook integration tests cover narration-synchronized captions and visuals. These deterministic checks do not establish audible synchronization on a particular recording.
