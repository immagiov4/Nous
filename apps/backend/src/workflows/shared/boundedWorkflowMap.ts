export const DEFAULT_WORKFLOW_STEP_CONCURRENCY = 4;

/** Preserves input order and drains started work after cancellation or a failed operation. */
export const boundedWorkflowMap = async <Input, Output>(
  inputs: readonly Input[],
  signal: AbortSignal,
  operation: (input: Input) => Promise<Output>,
  stage: 'stage-assets' | 'caption-images'
): Promise<Output[]> => {
  const started = performance.now();
  const results: Output[] = [];
  let next = 0;
  let active = 0;
  let peakActive = 0;
  let waitMs = 0;
  let failure: { reason: unknown } | undefined;

  const consume = async () => {
    while (!failure && !signal.aborted && next < inputs.length) {
      const index = next++;
      waitMs = Math.max(waitMs, performance.now() - started);
      active += 1;
      peakActive = Math.max(peakActive, active);
      try {
        results[index] = await operation(inputs[index]);
      } catch (reason) {
        failure ??= { reason };
      } finally {
        active -= 1;
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(inputs.length, DEFAULT_WORKFLOW_STEP_CONCURRENCY) }, consume)
  );
  console.info('[Lesson workflow] PDF image pool', {
    stage,
    items: inputs.length,
    peakActive,
    unstarted: inputs.length - next,
    maxWaitMs: Math.round(waitMs),
    cancelled: signal.aborted,
    failed: !!failure,
  });
  signal.throwIfAborted();
  if (failure) throw failure.reason;
  return results;
};
