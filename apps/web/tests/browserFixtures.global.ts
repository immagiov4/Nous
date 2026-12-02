import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build, preview } from 'vite';
import type { TestProject } from 'vitest/node';
import viteConfig from '../vite.config';

declare module 'vitest' {
  export interface ProvidedContext {
    browserFixtureUrl: string;
    studioRendererScripts: string[];
  }
}

export default async function setup(project: TestProject) {
  const output = await realpath(await mkdtemp(path.join(tmpdir(), 'nous-browser-fixtures-')));
  const cleanup = async () => {
    assert.equal(path.dirname(output), await realpath(tmpdir()));
    await rm(output, { recursive: true });
  };
  try {
    const config = viteConfig({ command: 'build', mode: 'test' });
    const studioRendererScripts: string[] = [];
    await build({
      ...config,
      configFile: false,
      logLevel: 'error',
      plugins: [
        ...(config.plugins ?? []),
        {
          name: 'record-studio-renderer-scripts',
          generateBundle(_options, bundle) {
            for (const chunk of Object.values(bundle)) {
              if (chunk.type !== 'chunk') continue;
              const containsRenderer = Object.entries(chunk.modules).some(
                ([id, module]) =>
                  module.renderedLength > 0 &&
                  /\/(?:studios\/algorithmRenderer|lessonStudios\/(?:algorithmLayout|functionPlot|graph|graphLayout|plane|planeDraw|trajectories|studioTypography)|utils\/visuals\/studioInterFont)\.ts$/u.test(
                    id
                  )
              );
              if (containsRenderer) studioRendererScripts.push(`/${chunk.fileName}`);
            }
          },
        },
      ],
      build: {
        ...config.build,
        outDir: output,
        rollupOptions: {
          input: [
            path.resolve('apps/web/tests/fixtures/imageGeometry.html'),
            path.resolve('apps/web/tests/fixtures/playbackLayout.html'),
            path.resolve('apps/web/tests/fixtures/contextComposer.html'),
            path.resolve('apps/web/tests/fixtures/playbackFocus.html'),
            path.resolve('apps/web/tests/fixtures/playbackOnset.html'),
            path.resolve('apps/web/tests/fixtures/audio-path.html'),
            path.resolve('apps/web/tests/fixtures/audio-production.html'),
            path.resolve('apps/web/tests/fixtures/readerGraphics.html'),
            path.resolve('apps/web/tests/fixtures/projectImageLifecycle.html'),
          ],
        },
      },
    });
    const server = await preview({
      configFile: false,
      root: path.resolve('apps/web'),
      build: { outDir: output },
      preview: { host: '127.0.0.1', port: 0 },
      logLevel: 'error',
    });
    try {
      const baseUrl = server.resolvedUrls?.local[0];
      assert(baseUrl, 'Browser fixture server must expose a local URL');
      project.provide('browserFixtureUrl', baseUrl);
      project.provide('studioRendererScripts', studioRendererScripts);
    } catch (error) {
      await server.close();
      throw error;
    }
    return async () => {
      try {
        await server.close();
      } finally {
        await cleanup();
      }
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
