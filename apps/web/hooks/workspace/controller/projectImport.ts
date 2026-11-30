import {
  getArchiveOperationErrorDiagnostic,
  warnImportRefreshFailed,
} from '../../../services/projects/archive/libraryArchiveDiagnostics.ts';
import {
  hasZipFileSignature,
  inspectProjectArchiveData,
  isProjectArchiveFile,
  readLegacyProjectImportData,
} from '../../../services/projects/archive/projectArchive.ts';
import { createProjectId } from '../../../services/projects/repository/projectSnapshot.ts';
import { prepareSnapshotForHydrationResult } from '../../../services/workspace/controller/snapshotHydration.ts';
import type { AppState, ProjectSnapshot } from '../../../types.ts';
import type { WorkspaceControllerContext } from './types.ts';

type ProjectImportContext = Pick<
  WorkspaceControllerContext,
  'domain' | 'persistHydratedSnapshot' | 'projectLibrary' | 'state'
>;

interface PreviousWorkspaceState {
  screenState: AppState;
  snapshot: ProjectSnapshot | null;
}

interface ProjectBackupImportOptions {
  readonly shouldHydrateWorkspace?: () => boolean;
}

const hasProjectArchiveExtension = (file: File): boolean =>
  file.name.toLowerCase().endsWith('.nous.zip');

const persistPreparedSnapshotIfChanged = async (
  context: Pick<WorkspaceControllerContext, 'projectLibrary'>,
  preparedSnapshot: ProjectSnapshot,
  didChange: boolean
) => {
  if (!didChange) {
    return;
  }

  await context.projectLibrary.persistSnapshot(preparedSnapshot);
};

const captureCurrentWorkspaceSnapshot = async (
  context: ProjectImportContext
): Promise<PreviousWorkspaceState> => {
  const projectId = context.projectLibrary.getCurrentProjectId();
  const storedSnapshot = projectId
    ? await context.projectLibrary.loadStoredProject(projectId)
    : null;
  return {
    screenState: context.state.getScreenState(),
    snapshot: storedSnapshot ? { ...storedSnapshot, ...context.domain.domainState } : null,
  };
};

const restoreWorkspaceAfterFailedImport = (
  context: ProjectImportContext,
  previousWorkspace: PreviousWorkspaceState
): void => {
  if (previousWorkspace.snapshot) {
    context.persistHydratedSnapshot(previousWorkspace.snapshot);
  } else {
    context.projectLibrary.setCurrentProjectId(null);
    context.domain.resetDomain();
    context.state.resetSessionState();
  }
  context.state.setScreenState(previousWorkspace.screenState);
};

class ProjectImportRollbackError extends Error {
  readonly cause: {
    readonly errors: readonly [unknown, unknown];
    readonly importError: unknown;
    readonly rollbackError: unknown;
  };

  constructor(message: string, importError: unknown, rollbackError: unknown) {
    super(message);
    this.name = 'ProjectImportRollbackError';
    this.cause = {
      errors: [importError, rollbackError],
      importError,
      rollbackError,
    };
  }
}

const rollbackFailedArchiveImport = async (
  context: ProjectImportContext,
  {
    archiveTargetProjectId,
    workspaceToRestore,
    importError,
  }: {
    archiveTargetProjectId: string | undefined;
    workspaceToRestore: PreviousWorkspaceState | null;
    importError: unknown;
  }
): Promise<void> => {
  if (!archiveTargetProjectId) return;

  try {
    await context.projectLibrary.deleteStoredProject(archiveTargetProjectId, {
      onRefreshError: refreshError => {
        console.warn('[Projects] Library reload failed after project import rollback.', {
          projectId: archiveTargetProjectId,
          importError: getArchiveOperationErrorDiagnostic(importError),
          refreshError: getArchiveOperationErrorDiagnostic(refreshError),
        });
      },
    });
  } catch (rollbackError) {
    console.error('[Projects] Failed to roll back an incomplete project import.', {
      projectId: archiveTargetProjectId,
      importError: getArchiveOperationErrorDiagnostic(importError),
      rollbackError: getArchiveOperationErrorDiagnostic(rollbackError),
    });
    throw new ProjectImportRollbackError(
      'Importazione non riuscita e rimozione del corso incompleta.',
      importError,
      rollbackError
    );
  } finally {
    if (workspaceToRestore) {
      restoreWorkspaceAfterFailedImport(context, workspaceToRestore);
    }
  }
};

export const importProjectBackupFile = async (
  context: ProjectImportContext,
  selectedFile: File,
  options: ProjectBackupImportOptions = {}
): Promise<ProjectSnapshot> => {
  const archiveProject = (await hasZipFileSignature(selectedFile))
    ? await inspectProjectArchiveData(selectedFile)
    : null;
  const previousWorkspace = archiveProject ? await captureCurrentWorkspaceSnapshot(context) : null;
  let archiveTargetProjectId: string | undefined;
  let didHydrateImportedSnapshot = false;
  let imported: Awaited<
    ReturnType<WorkspaceControllerContext['projectLibrary']['importProjectData']>
  >;
  try {
    if (archiveProject) {
      if (typeof archiveProject.id !== 'string' || !archiveProject.id.trim()) {
        throw new Error('Il backup contiene un corso senza identificatore.');
      }
      archiveTargetProjectId = createProjectId();
      imported = await context.projectLibrary.importProjectArchive(
        selectedFile,
        archiveTargetProjectId
      );
    } else {
      imported = await context.projectLibrary.importProjectData(
        await readLegacyProjectImportData(selectedFile)
      );
    }
    if (!imported) {
      throw new Error('Importazione del corso non riuscita.');
    }
    const { snapshot } = imported;
    const hydration = prepareSnapshotForHydrationResult(snapshot);
    const preparedSnapshot = hydration.snapshot;

    await persistPreparedSnapshotIfChanged(context, preparedSnapshot, hydration.didChange);
    if (options.shouldHydrateWorkspace?.() === false) return preparedSnapshot;
    context.persistHydratedSnapshot(preparedSnapshot);
    didHydrateImportedSnapshot = true;
    await context.projectLibrary.touchStoredProject(preparedSnapshot.id);
    try {
      await context.projectLibrary.refreshLibraryState({ afterImport: true });
    } catch (refreshError) {
      // The import is committed; a failed library read must never undo it.
      warnImportRefreshFailed(refreshError);
    }

    return preparedSnapshot;
  } catch (importError) {
    await rollbackFailedArchiveImport(context, {
      archiveTargetProjectId,
      workspaceToRestore: didHydrateImportedSnapshot ? previousWorkspace : null,
      importError,
    });
    throw importError;
  }
};

export const isNousBackupArchive = async (selectedFile: File): Promise<boolean> =>
  hasProjectArchiveExtension(selectedFile) && isProjectArchiveFile(selectedFile);
