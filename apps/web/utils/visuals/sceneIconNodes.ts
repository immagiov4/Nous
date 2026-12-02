export type IconNodes = Record<string, [string, Record<string, string>][]>;

let loadedNodes: IconNodes | null = null;
let loadingNodes: Promise<IconNodes> | undefined;

/** Share one outline dictionary across mounted icons and studio drawings. */
export const loadSceneIconNodes = (): Promise<IconNodes> => {
  loadingNodes ??= import('@tabler-icon-nodes')
    .then(module => {
      loadedNodes = module.default as unknown as IconNodes;
      return loadedNodes;
    })
    .catch((error: unknown) => {
      loadingNodes = undefined;
      // Icons are decorative: the scene text stays complete without them.
      console.error('Lesson scene icons could not be loaded.', error);
      throw error;
    });
  return loadingNodes;
};

/** A mounted icon can render immediately when the dictionary is already loaded. */
export const readSceneIconNodes = (): IconNodes | null => loadedNodes;
