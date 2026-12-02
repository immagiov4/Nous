import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

// Resolve TypeScript from the project when Bun installs the cruiser in its isolated store.
const compiler = new Map(
  ['typescript', 'typescript/package.json'].map(specifier => [
    specifier,
    import.meta.resolve(specifier),
  ])
);
export const compilerResolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = compiler.get(specifier);
    if (!url) return nextResolve(specifier, context);
    return nextResolve(context.conditions.includes('require') ? fileURLToPath(url) : url, context);
  },
});
