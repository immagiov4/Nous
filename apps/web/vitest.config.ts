import path from 'node:path';
import { defineConfig } from 'vitest/config';

const TEST_TIMEOUT_MS = 10_000;
// Measured with browser, parser, and registry tests on the 8-core/16-thread gate host.
const LOAD_SENSITIVE_WORKERS = 2;
const TEST_FILES = [
  'apps/web/tests/**/*.{test,spec}.{ts,tsx}',
  'apps/backend/tests/**/*.{test,spec}.{ts,tsx}',
  'scripts/**/*.{test,spec}.{ts,tsx}',
  'packages/playtest/tests/**/*.{test,spec}.ts',
  'e2e/**/tests/**/*.{test,spec}.ts',
];
const MERMAID_PARSER_TEST = 'apps/backend/tests/services/visuals/mermaidValidation.test.ts';
const BROWSER_FIXTURE_TESTS = [
  'apps/web/tests/components/workspace/PlaybackImageGeometry.test.ts',
  'apps/web/tests/utils/reader/lessonPlaybackSignal.test.ts',
  'apps/web/tests/components/workspace/PlaybackCausalLayout.test.ts',
  'apps/web/tests/components/workspace/ContextComposerLayout.test.ts',
  'apps/web/tests/components/workspace/ReaderGraphics.test.ts',
  'apps/web/tests/components/workspace/ProjectImageLifecycle.test.ts',
];
// These suites own browser/parser subprocesses, process fixtures, or production registry rebuilds.
const LOAD_SENSITIVE_TESTS = [
  'packages/playtest/tests/**/*.{test,spec}.ts',
  'e2e/**/tests/**/*.{test,spec}.ts',
  'apps/backend/tests/services/pdf/pdfTextFallbackProcess.test.ts',
  'apps/backend/tests/services/pdf/pdfFallbackProtocol.test.ts',
  'apps/backend/tests/services/pdf/pdfPageTranscription.test.ts',
  'apps/backend/tests/workflows/**/*Compatibility.test.ts',
  'apps/backend/tests/workflows/runtime/workflowRuntimeComposition.test.ts',
  'apps/backend/tests/workflows/runtime/workflowProcessCrash.integration.test.ts',
  'apps/backend/tests/workflows/persistence/postgresWorkflowRunStore.integration.test.ts',
  'apps/backend/tests/workflows/playback/lessonPlaybackStart.integration.test.ts',
  'apps/backend/tests/routes/lesson/lessonPlayback.test.ts',
  'scripts/quality/run-eslint-sonar.test.ts',
  'scripts/quality/check-changed.test.ts',
  'scripts/automation/heavy-run.test.ts',
  'scripts/evidence/scene-preference-benchmark.interrupt.test.ts',
  'scripts/automation/heavy-run-windows-job.test.ts',
  'scripts/automation/heavy-run-posix.test.ts',
  'scripts/evidence/select-workflow-postgres-contract.test.ts',
  'scripts/quality/summarize-gate-load.test.ts',
];

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
      '@shared': path.resolve(__dirname, '../../packages/shared-types'),
      '@tabler-icon-nodes': path.resolve(
        __dirname,
        '../../node_modules/@tabler/icons/tabler-nodes-outline.json'
      ),
    },
  },
  test: {
    // The matcher adapter imports the project's Vitest without declaring it as a peer.
    server: { deps: { inline: ['@testing-library/jest-dom'] } },
    environment: 'node',
    exclude: ['apps/web/dist/**', 'apps/backend/dist/**', '**/node_modules/**'],
    globals: false,
    projects: [
      {
        extends: true,
        test: {
          // The default group runs before suites that compete with cold parser subprocesses.
          name: 'mermaid-parser',
          include: [MERMAID_PARSER_TEST],
        },
      },
      {
        extends: true,
        test: {
          name: 'browser-fixtures',
          include: BROWSER_FIXTURE_TESTS,
          globalSetup: ['./apps/web/tests/browserFixtures.global.ts'],
          maxWorkers: LOAD_SENSITIVE_WORKERS,
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          name: 'load-sensitive',
          include: LOAD_SENSITIVE_TESTS,
          maxWorkers: LOAD_SENSITIVE_WORKERS,
          sequence: { groupOrder: 2 },
        },
      },
      {
        extends: true,
        test: {
          name: 'general',
          include: TEST_FILES,
          exclude: [MERMAID_PARSER_TEST, ...BROWSER_FIXTURE_TESTS, ...LOAD_SENSITIVE_TESTS],
          sequence: { groupOrder: 3 },
        },
      },
    ],
    setupFiles: ['./apps/web/tests/setup.ts'],
    testTimeout: TEST_TIMEOUT_MS,
    coverage: {
      provider: 'v8',
      reporter: ['lcovonly'],
      exclude: [
        '**/*.d.ts',
        'apps/web/dist/**',
        'apps/backend/dist/**',
        '**/node_modules/**',
        '**/tests/**',
        'services/tts-server/**',
      ],
    },
  },
});
