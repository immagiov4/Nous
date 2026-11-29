/** A test-controlled completion point using the project's ES2022 promise API. */
export const createDeferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => {
    resolve = complete;
  });
  return { promise, resolve };
};
