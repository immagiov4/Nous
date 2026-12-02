import { text } from 'node:stream/consumers';
import { JSDOM } from 'jsdom';

// Mermaid's sanitizer needs a DOM even when only parsing class diagrams.
const dom = new JSDOM('');
globalThis.window = dom.window;
try {
  // The bundled ESM build avoids loading the core entry's dependency graph in every child.
  const { default: mermaid } = await import('mermaid/dist/mermaid.esm.min.mjs');
  mermaid.initialize({ securityLevel: 'strict', startOnLoad: false });
  const codes = JSON.parse(await text(process.stdin));
  if (!Array.isArray(codes) || !codes.every(input => typeof input === 'string')) {
    throw new Error('Mermaid classification requires an array of strings.');
  }
  const results = [];
  for (const input of codes) {
    try {
      await mermaid.parse(input);
      results.push(true);
    } catch (error) {
      // Jison syntax errors carry the parser's location and expected tokens.
      results.push(error && typeof error === 'object' && 'hash' in error ? false : 'parser-error');
    }
  }
  process.stdout.write(JSON.stringify(results));
} finally {
  dom.window.close();
}
