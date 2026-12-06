<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/backend/src/workflows/courseGenerationWorkflow.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/courseGenerationWorkflow.ts)
- [apps/backend/src/workflows/lessonGenerationWorkflow.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/lessonGenerationWorkflow.ts)
- [apps/backend/src/workflows/courseGenerationPlanning.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/courseGenerationPlanning.ts)
- [apps/backend/src/services/lessonGenerationPreparation.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/services/lessonGenerationPreparation.ts)
- [apps/backend/src/services/lessonGenerationPrompt.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/services/lessonGenerationPrompt.ts)
- [packages/shared-types/lessonWritingContract.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonWritingContract.ts)
- [packages/shared-types/coursePlanningInstructions.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/coursePlanningInstructions.ts)
- [apps/backend/src/workflows/courseGenerationWorkflowContract.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/courseGenerationWorkflowContract.ts)

</details>

# Course & Lesson Generation

The Course & Lesson Generation system transforms raw source materials—such as PDFs, web content, and YouTube transcripts—into structured, pedagogical learning paths. It operates through a series of durable workflows that coordinate research, planning, verification, and content authoring. The system uses Professor Nous, a rigorous and accessible teacher persona, to ensure high-quality educational output.

Sources: [README.md](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/README.md), [packages/shared-types/lessonWritingContract.ts:203](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonWritingContract.ts#L203)

## System Architecture

The generation process is divided into two primary hierarchical workflows: Course Generation and Lesson Generation. Both rely on a shared infrastructure for research and source management.

### Workflow Hierarchy

1.  **Course Generation Workflow:** Coordinates the high-level structure, research, and syllabus creation.
2.  **Lesson Generation Workflow:** Handles the detailed authoring of individual lessons, including visuals and active pauses.

The following diagram illustrates the high-level flow from initial user request to the finalized course structure.

```mermaid
flowchart TD
    Request[User Request] --> Prep[Prepare Course]
    Prep --> Research[Gather Research]
    Research --> Planning[Draft & Refine Plan]
    Planning --> Verify[Verify Plan]
    Verify --> Finalize[Finalize Sources]
    Finalize --> Exercises[Place Exercises]
    Exercises --> Persist[Persist Course]
```
The diagram shows the sequential stages of the Course Generation Workflow.
Sources: [apps/backend/src/workflows/courseGenerationWorkflow.ts:252-280](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/courseGenerationWorkflow.ts#L252-L280)

## Course Planning & Research

Course planning determines the strategy and structure of the learning path based on the user's goals and available materials.

### Generation Strategies
The system supports four distinct strategies for generating a course:
- **Learn:** Topic-based research using web and YouTube data.
- **Single-source:** Based on one primary document.
- **Source-set:** Based on multiple provided documents.
- **Archive:** Based on a retained archive of files and symbols.

Sources: [apps/backend/src/workflows/courseGenerationWorkflowContract.ts:167](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/courseGenerationWorkflowContract.ts#L167), [apps/backend/src/workflows/courseGenerationPlanning.ts:107](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/courseGenerationPlanning.ts#L107)

### Research Phase
During the research phase, the system gathers external data to supplement primary sources or provide a foundation for topic-based courses.
- **Web Research:** Extracts factual briefs and citable sources.
- **YouTube Research:** Finds video candidates, extracts transcripts, and plans clips for pedagogical use.

Sources: [apps/backend/src/workflows/courseGenerationWorkflow.ts:256-265](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/courseGenerationWorkflow.ts#L256-L265), [apps/backend/src/workflows/courseGenerationPlanning.ts:110-120](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/courseGenerationPlanning.ts#L110-L120)

### Refinement and Verification
The system enforces structural quality through a "Draft-Verify-Refine" loop. Plans are assessed against several quality dimensions including granularity, progression, and prerequisite order.

| Dimension | Description |
| :--- | :--- |
| **Granularity** | Evaluates if lesson boundaries match requested grouping (e.g., small steps vs. fuller lessons). |
| **Progression** | Ensures a logical flow from foundational to advanced concepts. |
| **Prerequisites** | Verifies that concepts are taught before they are required. |
| **Coverage** | Ensures all required topics from source materials are included. |

Sources: [apps/backend/src/workflows/courseGenerationWorkflowContract.ts:311-325](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/courseGenerationWorkflowContract.ts#L311-L325), [packages/shared-types/coursePlanningInstructions.ts:63-65](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/coursePlanningInstructions.ts#L63-L65)

## Lesson Generation Workflow

Once a course plan is finalized, individual lessons are authored. This workflow handles content drafting, review, and the generation of interactive elements.

```mermaid
sequenceDiagram
    participant S as Services
    participant W as Workflow
    participant LLM as Model
    W->>S: prepareLesson()
    S-->>W: LessonContext
    W->>S: researchLesson()
    S->>LLM: Generate Research
    LLM-->>S: Evidence & Context
    W->>S: draftLesson()
    S->>LLM: Author Content
    LLM-->>S: Markdown & JSON
    W->>S: renderVisuals()
    S-->>W: Normalized Lesson
```
The sequence shows the internal operations of authoring a single lesson.
Sources: [apps/backend/src/workflows/lessonGenerationWorkflow.ts:340-365](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/lessonGenerationWorkflow.ts#L340-L365)

### Pedagogical Context Construction
Every lesson is generated within a "Binding Pedagogical Context." This context includes:
- **User Learning Profile:** Goals, experience level, and preferred learning style.
- **Syllabus Entry:** The lesson's place within the overall course.
- **Course Planning Instructions:** Explicit controls for depth and granularity.
- **Parent Context:** Content from previous lessons to ensure continuity.

Sources: [apps/backend/src/services/lessonGenerationPreparation.ts:25-50](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/services/lessonGenerationPreparation.ts#L25-L50), [apps/backend/src/services/lessonGenerationPrompt.ts:116-130](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/services/lessonGenerationPrompt.ts#L116-L130)

### Content Authoring Rules
The system follows strict writing rules to maintain educational quality:
- **First Exposure Rule:** Define concepts positively before discussing limits or alternatives.
- **Self-Sufficiency:** The lesson must be understandable without opening original source documents.
- **Technical Notation:** Symbols and formulas must be immediately connected to plain-language explanations.
- **Markdown Integrity:** Prose must remain discursive; lists and tables are used only when they clarify relationships.

Sources: [packages/shared-types/lessonWritingContract.ts:31-40, 115-120, 140-145](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonWritingContract.ts#L31-L40)

### Lesson review contract

[Lesson review](../../../apps/backend/src/services/lessonGenerationVerification.ts) returns a corrected candidate, an integrity assessment and a report keyed by the required check IDs. Each check's output schema permits only its allowed statuses. Local validation also requires a judgment for relevant artifacts present in either the original or corrected candidate.

After those checks pass, the [fence classifier](../../../apps/backend/src/services/lessonFenceClassification.ts) enumerates the corrected candidate's remaining text/plaintext or unlabelled fences with the shared Markdown parser. Only candidates with ambiguous fences incur a classification request. The request has one required key per server-issued fence ID; missing/unknown decisions and prose classifications reject the same review attempt before checkpoint acceptance. Retry limits, provider selection and cancellation remain owned by the enclosing review operation.

## Learning Aids & Visuals

Lessons are enriched with interactive and visual elements to support diverse learning styles.

### Active Pauses
Content blocks can contain "Active Pauses" (quizzes and exercises). These are placed strategically after the passage that teaches the required concepts. Supported exercise types include multiple-choice questions, reasoning tasks, and application exercises.

Sources: [apps/backend/src/services/lessonGenerationPrompt.ts:184-192](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/services/lessonGenerationPrompt.ts#L184-L192), [packages/shared-types/lessonWritingContract.ts:148-155](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonWritingContract.ts#L148-L155)

### Visual Artifacts
The system plans and renders various visual types:
- **Illustrative Images:** Raster illustrations for physical or stylized reality.
- **Lesson Scenes:** Abstract structures like flowcharts, timelines, or comparisons.
- **Interactive HTML:** Labs or simulations requiring user interaction.
- **Formula Spotlight:** LaTeX-based explanations that highlight specific symbols during narration.

Sources: [packages/shared-types/lessonVisualContracts.ts:117-130, 246-250](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonVisualContracts.ts#L117-L130), [apps/backend/src/services/lessonScenes/lessonSceneGeneration.ts:145-165](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/services/lessonScenes/lessonSceneGeneration.ts#L145-L165)

## Data Models

### Course Planning Controls
Controls allow users to adjust the "weight" of the generated content.

| Parameter | Options | Description |
| :--- | :--- | :--- |
| **Depth** | much-less, less, auto, more, much-more | Controls the amount of optional elaboration and enrichment. |
| **Granularity** | much-less, less, auto, more, much-more | Determines lesson size, from "smallest steps" to "broadest results." |

Sources: [packages/shared-types/coursePlanningInstructions.ts:16-55](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/coursePlanningInstructions.ts#L16-L55)

### Lesson Content Structure
The final lesson is a structured object containing multiple content types.

```mermaid
classDiagram
    class LessonContent {
        +string sectionTitle
        +string sectionDescription
        +ContentBlock[] contentBlocks
    }
    class ContentBlock {
        +string markdown
        +ActivePause[] activePauses
        +VisualArtifact[] visuals
        +YouTubeClip[] videoClips
    }
    LessonContent "1" *-- "many" ContentBlock
```
Sources: [apps/backend/src/workflows/lessonGenerationWorkflowContract.ts:153-178](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/lessonGenerationWorkflowContract.ts#L153-L178), [apps/backend/src/services/lessonGenerationNormalization.ts:15-30](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/services/lessonGenerationNormalization.ts#L15-L30)

## YouTube research

YouTube research uses the Apify Actor `tubetext/youtube-transcript-fast`, authenticated by the server-only `APIFY_TOKEN`. One run per query supplies up to six videos in relevance order, timed captions, views and likes. Nous requests the lesson's language first and English as a fallback. For English lessons, it requests English alone. It prefers manual captions and uses existing captions in the requested languages. The segments support lesson sources and bounded video clips. Keyword searches return videos. Comment counts, channel verification and playlist previews are unavailable from this integration.

Sources: [YouTube research service](../../../apps/backend/src/services/youtubeResearch.ts), [YouTube research routes](../../../apps/backend/src/routes/media/youtube.ts), [provider trial](https://github.com/immagiov4/Nous/issues/508).

## Summary

Course & Lesson Generation in Nous is a multi-stage process that prioritizes pedagogical rigor and source fidelity. By using durable workflows, the system ensures that research, planning, and authoring are consistent and verifiable. The final output is a rich, interactive learning experience that adapts to user preferences while remaining grounded in authoritative source material.

Sources: [packages/shared-types/lessonWritingContract.ts:203-210](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/packages/shared-types/lessonWritingContract.ts#L203-L210), [apps/backend/src/workflows/courseGenerationPlanning.ts:400-410](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/workflows/courseGenerationPlanning.ts#L400-L410)

## Model targets

The lesson starter resolves the learner's model profile before creating a run. `draftLesson`, `reviewLesson`, and the study aids can use independent providers, models and reasoning levels. Pedagogical review and factual evidence verification share the review target. The default uses Terra medium for drafting and Luna high for review. A saved lesson override becomes both targets when migrating a flat configuration. Runs already started continue with their recorded definition and configuration.

## Course visual bank

The visual bank uses the course plan to prepare illustrations for a plan revision. One planning request reads the lesson descriptions, key concepts, guiding questions and source URLs. The caller identifies lessons that already have a source image, which takes precedence. Commons proposals use Wikimedia search in the lesson language with an English query. Generated proposals fill 4×4 atlases in lesson order, up to 16 illustrations per atlas.

Opening a lesson starts the bank for the current plan in the background. Opening an imported lesson or resuming a saved lesson from the Library uses the same trigger. Creating or importing the course leaves image generation idle. Lesson generation saves the reviewed text before preparing optional visuals. The reader can open the saved lesson while rendering continues. Available visuals attach in a later revision if the same lesson and sources are still current. Drafting and review require the explanation to stand on its own and allow figure references only for supplied original images selected and placed in the lesson.

If the alignment check is temporarily unavailable, the reader retries the visual step. If those attempts run out, the saved lesson keeps the slot so opening the lesson can try again. A missing panel or a completed alignment rejection lets the reader continue to the applicable visual or text fallback.

The reader attaches an approved panel only when it supports the finalized passage. When Image Annotate supplies highlights, the saved visual keeps them so Listening can sync them to the narration. Exports keep a single copy of the crop when both views reference it. Each brief carries a subject phrase in the lesson language. A planner decision to use text or a simple diagram, or a Luna rejection, applies when the passage matches the brief unambiguously. A rejected or intentionally text-only passage has no visual retry control. A technical retry can reuse a ready panel or use the applicable Commons, simple-diagram or text fallback.

Approved Commons images and generated crops are project assets with their source credits. Luna reviews each generated crop in isolation. A rejected crop records its reason and a text or simple-diagram fallback. When Commons has no eligible image or direct OpenAI images are unavailable, a passage that matches one brief uses its planned fallback. Bank identity includes the project incarnation, course and plan revision. A repeated start reuses the active or completed run for that identity. Restoring a deleted project starts a separate bank. A failed, cancelled or expired run can start a successor. Enabling OpenAI or configuring its backend key also restarts a bank that skipped generated panels for that reason. Recovery reuses available approved crops and recorded editorial rejections. For courses in languages other than English, opening a lesson replaces a completed v1 bank with a localized bank. The new plan keeps Luna's existing rejection when it proposes the same brief again.

## 👁️ Observability

[Workflow state](../../../apps/backend/src/routes/workflow/workflows.ts) exposes the lesson run's node statuses and failures. [Attempt logs](../../../apps/backend/src/workflows/diagnostics/workflowObservability.ts) distinguish retries, checkpoint replay and completion by run and node. The [persistence tests](../../../apps/backend/tests/workflows/lesson/lessonGenerationPersistence.test.ts) cover atomic adoption, replacement of learner state and compensation. A completed run proves that content was committed, while the explanation's factual and teaching quality still requires the [testing and quality guidance](../09-section-tools/02-p-testing-quality.md).

When a project still has embedded document images, the reviewed-text save stores the previous assets in the same transaction as the new lesson. The rollback service can locate those assets by run and node and restore embedded images even when no lesson refers to them. The current reviewed-text step keeps the saved revision if optional visuals are interrupted. Lesson results include the images backed by project asset references, and other lessons can still use embedded images from the project snapshot.

If a step's output passes schema validation but fails JSON serialization, the attempt records `workflow_step_output_invalid` with `details.reason: output_serialization_failed`. A schema rejection reports its sanitized validation issue. Neither diagnostic includes values from the output.

Failed document-source attempts retain `error.details.substages` with elapsed milliseconds and outcomes for project loading, PDF extraction, asset staging, captioning and provider-result persistence. The same diagnostic reaches the failed node and terminal run through the existing workflow failure records. A deadline snapshot includes interrupted work even when a dependency ignores cancellation; substage diagnostics contain technical error fields rather than source text, filenames, image bytes or captions. These observations identify the failing boundary without establishing the cause of an earlier run that lacks them.

OpenRouter PDF caption requests contribute phase and timing to the workflow's `diagnostic.modelCall` field. An `awaiting-output` snapshot locates the wait within the hosted request. It contains no image bytes, prompt text or caption and cannot identify which part of the provider's request handling is stalled.

Lesson-review fence classification is observable through the `workflow.lesson-fence-classification` event. The [workflow logger](../../../apps/backend/src/workflows/workflowObservability.ts) owns its diagnostic contract.

For a profiled run, the saved `lessonModels` and `liveModels` contain the targets used by the worker after restart and on retry. Draft and review failures identify the model selected for that node. These records show routing and retry behavior. Model quality and billed costs require a provider run.

The saved `visual.image` holds the image provider and model selected when the run starts. Successful direct OpenAI image requests record the provider, model and reported token counts in workflow usage. With exchange capture enabled for synthetic evidence runs, X-ray also receives the prompt, model, requested dimensions and quality, outcome, duration and reported usage. The exchange omits image bytes and credentials. When the Images API returns the token breakdown without a charge amount, workflow usage records an estimate at the standard direct Images rates for that model. Estimated amounts and provider-reported charges occupy separate fields. A disabled or unconfigured integration records a configuration error before dispatch. See [Direct OpenAI image generation](../../../docs/DEPLOYMENT.md#direct-openai-image-generation) for the diagnostic codes and deployment settings.

The admin research endpoint reports candidate decisions, caption languages and kinds, segments, request counts and timings. An unavailable video adds a content-free `provider-item-unavailable` entry. A malformed dataset produces `youtube_provider_invalid_dataset`. Research stops when the HTTP client disconnects. If an Apify run reaches its 90-second deadline, Nous reports `youtube_provider_deadline_exceeded` and shows the research as unavailable. Allowance exhaustion and payment refusals have separate diagnostic codes. When a completed run’s dataset remains unavailable after recovery, the research reports the failure without starting another paid run.

Course visual bank worker events join on the workflow run ID, course ID and atlas batch ID. Panel events also identify the brief, grid and crop rectangle. Consumer alignment and reader fallback events identify the consuming run and the decision. Alignment uses a UUID in the AI usage table and reports the bank brief separately. Review events report the model, duration, cost source and Luna verdict code. The detailed editorial reason is stored in the bank. Workflow AI usage records provider-reported charges and available token-based estimates by node and attempt. It can account for a batch's review calls together. A started batch with no later event can indicate abrupt worker loss. A later attempt can recover an atlas whose response was recorded and reports the reuse in its batch events. A confirmed provider rejection such as HTTP 429 appears with its status in the retry diagnostic. If the dispatch outcome cannot be recovered or confirmed, the batch reports `atlas-dispatch-uncertain`. A completed bank records reclaimed atlas batches in its workflow output. Only approved crops become project assets.

Consumer logs under `[course-visual-bank]` report enqueue deduplication, bank status at visual preparation, the lesson and matching brief, alignment outcomes, and playback reuse by asset ID. The workflow run and lesson IDs connect the consumer decision to its bank record. A missing or pending bank is recorded separately from an editorial rejection.

The [visual bank tests](../../../apps/backend/tests/workflows/visuals/courseVisualBank.test.ts) exercise generated and Commons routing, crop isolation, Luna verdicts, localized passage matching and recovery from uncertain atlas dispatch. The [PostgreSQL test](../../../apps/backend/tests/workflows/visuals/courseVisualBank.integration.test.ts) checks atlas staging retries, crop adoption, metered panel alignment, terminal cleanup and project restore with simulated provider responses. Raster and embedded-image steps recover a verified workflow-owned asset if staging completed before the receipt was recorded. Those steps can issue a new provider request if the process exits during generation or before saving its response.
