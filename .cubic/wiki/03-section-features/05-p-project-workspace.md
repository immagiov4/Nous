<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/backend/src/projects/library/libraryExport.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExport.ts)
- [apps/backend/src/projects/library/libraryExportWorkspace.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExportWorkspace.ts)
- [apps/backend/tests/projects/library/libraryExport.test.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/tests/projects/libraryExport.test.ts)
- [apps/backend/src/routes/assistant/chatPrompts.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/routes/chatPrompts.ts)
- [apps/backend/src/routes/assistant/libraryChat.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/routes/libraryChat.ts)
- [apps/backend/tests/routes/library/projects.test.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/tests/routes/projects.test.ts)

</details>

# Library & Workspace Export

The Library & Workspace Export system manages the generation, staging, and delivery of project archives and complete library backups. It allows you to package your learning materials, including project metadata, course structures, assets, and folders, into import-compatible ZIP archives for backup or migration.

The system ensures data integrity through SHA-256 checksums and uses a durable checkpoint mechanism to resume interrupted exports. It operates within a specialized workspace directory, managing temporary partial files before finalizing the delivery.

Sources: [apps/backend/src/projects/library/libraryExport.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExport.ts), [apps/backend/src/projects/library/libraryExportWorkspace.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExportWorkspace.ts)

## System Architecture

The export architecture coordinates between the database (ProjectStore), the physical file system (Workspace), and the client delivery mechanism.

```mermaid
flowchart TD
    API[LibraryExportApi] --> Coord[Export Coordinator]
    API --> Deliv[Export Delivery]
    Coord --> Ops[Export Operations]
    Ops --> Work[LibraryExportWorkspace]
    Ops --> Store[ProjectStore]
    Work --> FS[(Filesystem)]
    Store --> DB[(Postgres)]
```
The diagram shows the coordination between high-level API interfaces and the underlying persistence layers.
Sources: [apps/backend/src/projects/library/libraryExport.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExport.ts), [apps/backend/tests/projects/library/libraryExport.test.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/tests/projects/libraryExport.test.ts)

### Key Components

| Component | Responsibility |
| :--- | :--- |
| `LibraryExportApi` | Provides the public interface for starting runs, checking status, and creating download access. |
| `LibraryExportCoordinator` | Manages global execution limits and schedules background tasks. |
| `LibraryExportWorkspace` | Resolves paths, writes project archives, and generates the final library ZIP. |
| `LibraryExportRunStore` | Persists the state of current and past export runs, including project checkpoints. |
| `LibraryExportDelivery` | Handles retention policies, cleanup, and one-time download token verification. |

Sources: [apps/backend/src/projects/library/libraryExport.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExport.ts), [apps/backend/src/projects/library/libraryExportWorkspace.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExportWorkspace.ts)

## Export Process Flow

An export run progresses through specific phases to ensure all projects are successfully archived before creating the master library manifest.

Course archives and the course archives inside library backups retain saved lesson rasters and image annotation specs with their attribution. Restore remaps asset IDs into the destination course. A Commons credit retains its work and license links, and generated provenance retains its provider, model and any atlas and panel identifiers. The reader can display the restored images and credits before any playback preparation runs.

1.  **Preparation**: The system reads the user's library snapshot, identifying all projects, folders, and placements.
2.  **Project Archiving**: For each project, the system generates a backup archive containing project JSON and assets. It saves a checkpoint after each successful project write.
3.  **Library Archiving**: The system aggregates all project archives into a single library ZIP and includes a `manifest.json`.
4.  **Integrity Check**: The system verifies the final archive against expected byte sizes and SHA-256 hashes.
5.  **Ready**: The run completes, and the user can request a download token.

```mermaid
sequenceDiagram
    participant U as User
    participant A as LibraryExportApi
    participant C as Coordinator
    participant W as Workspace
    U->>A: startOrResume(userId)
    A->>C: schedule(runId)
    loop For each Project
        C->>W: writeProjectArchive()
        W-->>C: file metadata (sha256)
        C->>A: checkpointProject()
    end
    C->>W: createLibraryArchive(manifest)
    W-->>A: markCompleted()
    A-->>U: status: "completed"
```
The sequence illustrates the progression from user request to background completion and checkpointing.
Sources: [apps/backend/src/projects/library/libraryExport.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExport.ts), [apps/backend/src/projects/library/libraryExportWorkspace.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExportWorkspace.ts), [apps/backend/tests/projects/library/libraryExport.test.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/tests/projects/libraryExport.test.ts)

## Workspace Management

The `LibraryExportWorkspace` handles file operations in a root directory defined by the `LIBRARY_EXPORT_ROOT` environment variable. It defaults to a `nous-library-exports` subfolder in the system's temporary directory.

### File Atomicity
To prevent corrupted downloads, the workspace writes data to `.partial` files. Once a write operation completes and the system verifies the data, it renames the partial file to its final destination.
Sources: [apps/backend/src/projects/library/libraryExportWorkspace.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExportWorkspace.ts)

### Checkpoint Verification
The system uses checkpoints to avoid re-processing projects if a run is interrupted. A project is skipped if the existing file in the workspace matches the `archiveBytes` and `archiveSha256` stored in the checkpoint.
Sources: [apps/backend/src/projects/library/libraryExportWorkspace.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExportWorkspace.ts), [apps/backend/src/projects/library/libraryExport.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExport.ts)

## Resumability and Conflict Handling

The export system is designed to handle backend restarts and project modifications during a run.

*   **Process Interruption**: If the backend stops, the `recoverPendingRuns()` function identifies "running" tasks and re-schedules them using existing checkpoints.
*   **Stale Projects**: If a project selected for export is deleted or modified (revision change) before its checkpoint is written, the run fails with `LIBRARY_EXPORT_EXPECTED_PROJECT_CHANGED`.
*   **Identity Verification**: The system tracks `incarnationId` and `revision` for every project. It refuses to resume a run if the project identity in the database no longer matches the identity captured when the run started.

Sources: [apps/backend/src/projects/library/libraryExport.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExport.ts), [apps/backend/tests/projects/library/libraryExport.test.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/tests/projects/libraryExport.test.ts)

## Delivery and Download

Downloads are protected by a one-time use token mechanism to ensure security and enforce retention policies.

1.  **Token Generation**: You call `createDownloadAccess(userId, runId)` to obtain a short-lived token.
2.  **Retrieval**: You use this token to POST to the download endpoint. The system verifies the token and streams the ZIP file.
3.  **Expiration**: Upon successful download, the system marks the run as "downloaded" and schedules immediate cleanup of the workspace files.
4.  **Retention**: Completed archives that are not downloaded are automatically reclaimed after a configurable retention period (defaulting to 24 hours).

Sources: [apps/backend/src/projects/library/libraryExport.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/projects/libraryExport.ts), [apps/backend/tests/projects/library/libraryExport.test.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/tests/projects/libraryExport.test.ts)

## Library Retrieval in Chat

The export system's logic regarding library structure is also utilized by the backend AI agents to provide library-aware responses.

Tools like `getProjectStructures` and `searchLibrary` allow the AI to navigate the same folders and placements used in the export manifest. This ensures that the "Whole Library Scope" mentioned in chat prompts matches the actual content available for export.

Sources: [apps/backend/src/routes/assistant/chatPrompts.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/routes/chatPrompts.ts), [apps/backend/src/routes/assistant/libraryChat.ts](https://github.com/immagiov4/Nous/blob/21ec8b9ef2e9c48eae54d59ba738a6dc8f10dee6/apps/backend/src/routes/libraryChat.ts)

## Summary

The Library & Workspace Export system provides a robust, background-processed pipeline for generating full library backups. It prioritizes data consistency through project-level checkpointing and file-system atomicity, while managing server resources through global execution limits and automated cleanup of expired or downloaded archives.

## Retry a failed interview from its saved draft

Interview startup saves a draft before waiting for the interview. If startup fails, the draft retains its prepared sources and original objective, so reopening it can retry after a browser reload. Hydrated source text serves the interview request; persistence keeps the source references needed to recover it. A failed startup or unsuccessful navigation preserves that preparation.

A successful reopen adopts the recovered interview. Older overlapping starts and retries must preserve that run and leave the newer workspace usable. Superseded operations omit obsolete warnings; explicit Stop retains cancellation and draft-cleanup ownership. The [workspace controller](../../../apps/web/hooks/workspace/controller/assessmentPlanning.ts) coordinates interview startup with [project opening](../../../apps/web/hooks/workspace/controller/projectLifecycle.ts).

## Annotation saves across prepared playback

A note or saved playback visual can commit across an unrelated project revision when its original annotation, content, visual and lesson-generation context still matches under the project transaction lock. A dirty local snapshot keeps strict revision checks; competing edits to that context remain conflicts. The [project library](../../../apps/web/hooks/library/useProjectLibrary.ts) retains revision authority until remote changes are reloaded, and a failed reload cannot undo a committed annotation. The plain-note composer keeps its input when persistence is rejected and closes only after a successful acknowledgement of that same menu.

## 👁️ Observability

The [project routes](../../../apps/backend/src/routes/library/projects.ts) report revision conflicts as HTTP 409 with an error code. `[Nous][ProjectWrite] Revision conflict` records the request correlation and available expected/current revisions without course, note or annotation identifiers. HTTP lifecycle logs use the canonical declared template for aliased routes, preserving the request duration and response size. A request ID links the rejection to that lifecycle event; revisions can be unavailable for a late compare-and-set failure, and these signals do not establish which edit should win. [Library export](../../../apps/backend/src/projects/library/libraryExport.ts) exposes persisted progress and logs checkpoints, completion and failure with the export run, phase and elapsed time. The [database contract tests](../../../apps/backend/tests/projects/library/libraryExportRunStore.integration.test.ts) cover restart persistence and rejection of stale completion. These signals locate a rejected save or interrupted export; they do not explain the semantic differences between competing project edits.

Interview startup traces identify preserved drafts and safe failure metadata; abandoned starts suppress stale source warnings. [Controller regressions](../../../apps/web/tests/hooks/workspace/useWorkspaceController.test.ts) verify overlapping opens, Stop and answerability of adopted runs. The [Chromium recovery proof](../../../e2e/nous/tests/interviewRecovery.browser.ts) verifies that a failed startup survives reload with the same objective, sources and project identity. These checks establish recovery behavior; they do not identify the cause of a historical provider failure.

After a failed single-course archive import, the [import controller](../../../apps/web/hooks/workspace/controller/projectImport.ts) logs whether rollback could not confirm deletion or confirmed deletion and then failed to reload the library. Each browser console event includes the generated course ID and bounded diagnostics for the import and secondary failure. An incomplete-removal error keeps both original exceptions in its internal cause. The [library hook regressions](../../../apps/web/tests/hooks/library/useProjectLibrary.dom.test.tsx) exercise both outcomes using synthetic repository failures.

Inspect the course archive's `project.json` for image provenance and its attachment manifest for referenced asset IDs. The imported course snapshot exposes the replacement IDs alongside the credit data. Invalid provenance fails through the existing backup asset validation, whose user-facing error covers all invalid asset references. Use the shared image provenance schema to distinguish a credit field error from an attachment reference error.
