type ShutdownAction = () => void | Promise<void>;

interface BackendShutdownResources {
  closeAccountStore: ShutdownAction;
  closeSpeechPreparation?: ShutdownAction;
  closeCodex: ShutdownAction;
  closeHttpServer: ShutdownAction;
  closeLibraryExports: ShutdownAction;
  closeProjectRevisionStreams: () => number;
  closeWorkflow: ShutdownAction;
  stopFeedback: ShutdownAction;
}

export const closeBackendResources = async ({
  closeAccountStore,
  closeSpeechPreparation,
  closeCodex,
  closeHttpServer,
  closeLibraryExports,
  closeProjectRevisionStreams,
  closeWorkflow,
  stopFeedback,
}: BackendShutdownResources): Promise<void> => {
  const failures: unknown[] = [];
  const attempt = async (action: ShutdownAction): Promise<void> => {
    try {
      await action();
    } catch (error) {
      failures.push(error);
    }
  };

  const httpClosed = attempt(closeHttpServer);
  await attempt(() => {
    console.info('[Backend] Closed project revision streams.', {
      subscribers: closeProjectRevisionStreams(),
    });
  });
  await attempt(stopFeedback);
  await attempt(closeLibraryExports);
  await attempt(closeCodex);
  await attempt(closeWorkflow);
  await httpClosed;
  await attempt(closeAccountStore);
  if (closeSpeechPreparation) await attempt(closeSpeechPreparation);

  if (failures.length > 0) {
    throw new AggregateError(failures, 'Backend shutdown did not close every resource cleanly.');
  }
};
