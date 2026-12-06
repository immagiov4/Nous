import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { chromium, firefox, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, assert, beforeAll, describe, expect, inject, test } from 'vitest';
import { withMutedAudio } from '../../../../../scripts/development/browser-audio';
import viteConfig from '../../../vite.config';

const engine = process.env.NOUS_IMAGE_LIFECYCLE_BROWSER === 'firefox' ? firefox : chromium;
const chart = '.image-annotation-chart';
const raster = `${chart} image`;

async function watchAnnotationBeats(page: Page) {
  await page.addInitScript(() => {
    const beats = new Set<string>();
    const observer = new MutationObserver(() => {
      for (const label of document.querySelectorAll('.image-annotation-chart title')) {
        if (label.textContent) beats.add(label.textContent);
      }
      document.documentElement?.setAttribute('data-observed-beats', JSON.stringify([...beats]));
    });
    observer.observe(document, { childList: true, characterData: true, subtree: true });
  });
}

async function waitForBeat(page: Page, label: string) {
  await page.waitForFunction(
    beat => JSON.parse(document.documentElement.dataset.observedBeats ?? '[]').includes(beat),
    label
  );
}

async function openLesson(
  page: Page,
  requestTokens: string[],
  {
    storageUnavailable = () => false,
    query = '',
    baseUrl = inject('browserFixtureUrl'),
  }: {
    storageUnavailable?: () => boolean;
    query?: string;
    baseUrl?: string;
  } = {}
) {
  await page.route('**/api/projects/image-lifecycle/assets/*', async route => {
    requestTokens.push(route.request().headers().authorization);
    const dataUrl = await page.locator('#root[data-image]').getAttribute('data-image');
    const bytes = Buffer.from(dataUrl?.split(',')[1] ?? '', 'base64');
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (
      requestTokens.at(-1) !== 'Bearer synthetic-project-image-session' ||
      !route.request().url().endsWith(`/${hash}`)
    ) {
      await route.fulfill({ status: 403 });
      return;
    }
    if (storageUnavailable()) {
      await route.fulfill({ status: 503 });
      return;
    }
    await route.fulfill({
      headers: { 'Cache-Control': 'private, no-store' },
      contentType: 'image/png',
      body: bytes,
    });
  });
  await page.goto(
    new URL(`/tests/fixtures/projectImageLifecycle.html${query}`, baseUrl).toString()
  );
}

describe('photography course annotations in the Vite development server', () => {
  let server: ViteDevServer | undefined;
  let devUrl: string;
  beforeAll(async () => {
    const config = viteConfig({ command: 'serve', mode: 'development' });
    server = await createServer({
      ...config,
      configFile: false,
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
    });
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error('Expected the Vite development URL');
    devUrl = url;
  });
  afterAll(() => server?.close());

  test.each([
    ['reader', 'Raggi da una sorgente puntiforme'],
    ['listening', 'Sfera e ombra sul piano blu'],
  ])(
    'draws the %s annotation when a raw font request would return HTML',
    async (surface, title) => {
      const browser = await engine.launch(withMutedAudio({ headless: true }));
      try {
        const page = await browser.newPage({
          locale: 'en-US',
          viewport: { width: 1200, height: 900 },
        });
        // Reproduce the response from Vite's Windows cross-drive /@fs/ request on any host.
        await page.route(
          url =>
            url.pathname.startsWith('/@fs/') &&
            url.pathname.endsWith('/InterVariable.woff2') &&
            !url.search,
          route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html></html>' })
        );
        await openLesson(page, [], { query: `?photography=${surface}`, baseUrl: devUrl });
        const annotation = page.locator(`${chart}[aria-label="${title}"]`);
        const unavailable = page.getByText('This visual is unavailable.');
        await annotation.or(unavailable).first().waitFor({ state: 'visible', timeout: 12_000 });
        expect(await unavailable.count()).toBe(0);
        await annotation.locator('image').waitFor({ state: 'visible', timeout: 5_000 });
        if (surface === 'reader') {
          const crop = page
            .locator('figure')
            .filter({ has: page.getByAltText('Sfera e ombra sul piano blu') });
          await crop
            .getByText('AI illustration', { exact: true })
            .waitFor({ state: 'visible', timeout: 5_000 });
        }
      } finally {
        await browser.close();
      }
    },
    30_000
  );
});

async function waitForImages(page: Page) {
  await page.locator(raster).waitFor({ state: 'visible' });
  await page.locator('img[alt="Persisted PDF figure"][aria-busy="false"]').waitFor({
    state: 'attached',
  });
}

async function expectPainted(page: Page) {
  const bytes = await page.locator('.image-annotation-clip').screenshot();
  const greenPixels = await page.evaluate(async encoded => {
    const image = new Image();
    image.src = `data:image/png;base64,${encoded}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const draw = canvas.getContext('2d');
    if (!draw) throw new Error('Expected a canvas context');
    draw.drawImage(image, 0, 0);
    const { data } = draw.getImageData(0, 0, canvas.width, canvas.height);
    let green = 0;
    for (let index = 0; index < data.length; index += 4) {
      if (data[index + 1] > data[index] * 2 && data[index + 1] > data[index + 2]) green++;
    }
    return green;
  }, bytes.toString('base64'));
  expect(greenPixels).toBeGreaterThan(0);
}

test('listening shows a static project illustration before and after a seek', async () => {
  const browser = await engine.launch(withMutedAudio({ headless: true }));
  const evidence = process.env.NOUS_IMAGE_LIFECYCLE_EVIDENCE;
  try {
    const context = await browser.newContext({
      viewport: { width: 1200, height: 900 },
      recordVideo: evidence ? { dir: evidence } : undefined,
    });
    if (evidence) await context.tracing.start({ screenshots: true, snapshots: true });
    try {
      const page = await context.newPage();
      const requests: string[] = [];
      await openLesson(page, requests, { query: '?photography=static' });
      await page.locator(raster).waitFor({ state: 'visible', timeout: 7000 });
      const initial = await page.locator(raster).boundingBox();
      expect(initial?.width).toBeGreaterThan(0);
      await expectPainted(page);
      await page.getByRole('button', { name: 'Seek forward' }).click();
      await expectPainted(page);
      expect(await page.locator(raster).boundingBox()).toEqual(initial);
      expect(
        await page.locator(`${chart} [visibility="visible"], ${chart} path[d]:not([d=""])`).count()
      ).toBe(0);
      expect(requests).toHaveLength(1);
    } finally {
      if (evidence) await context.tracing.stop({ path: `${evidence}/static-listening.zip` });
      await context.close();
    }
  } finally {
    await browser.close();
  }
}, 25_000);

test('listening paints a continuous zoom-out without rebuilding the image viewport', async () => {
  const browser = await engine.launch(withMutedAudio({ headless: true }));
  const evidence = process.env.NOUS_IMAGE_LIFECYCLE_EVIDENCE;
  try {
    const context = await browser.newContext({
      viewport: { width: 1200, height: 900 },
      recordVideo: evidence ? { dir: evidence } : undefined,
    });
    if (evidence) await context.tracing.start({ screenshots: true, snapshots: true });
    try {
      const page = await context.newPage();
      await openLesson(page, [], { query: '?photography=zoom-out' });
      const image = page.locator(raster);
      await image.waitFor({ state: 'visible' });
      await page
        .locator(`${chart} title`)
        .getByText('First subnet', { exact: true })
        .waitFor({ state: 'attached' });
      await page.getByRole('button', { name: 'Play transition' }).click();
      const frames = await image.evaluate(async raster => {
        const viewport = raster.parentElement;
        const backdrop = viewport?.querySelector('.image-annotation-backdrop');
        if (!viewport || !backdrop) throw new Error('Expected the image viewport and backdrop');
        const read = () => {
          const { x, y, width, height } = raster.getBoundingClientRect();
          return {
            x,
            y,
            width,
            height,
            viewport: viewport.getAttribute('style'),
            backdropWidth: backdrop.getBoundingClientRect().width,
            label: raster.closest('.chart')?.querySelector('title')?.textContent,
          };
        };
        const observed = [read()];
        const cueDeadline = performance.now() + 8000;
        while (observed[0].label !== 'Overview' && performance.now() < cueDeadline) {
          await new Promise(requestAnimationFrame);
          observed[0] = read();
        }
        if (observed[0].label !== 'Overview') throw new Error('Overview cue did not play');
        const endAt = performance.now() + 750;
        while (performance.now() < endAt) {
          await new Promise(requestAnimationFrame);
          observed.push(read());
        }
        return observed;
      });
      if (evidence)
        await writeFile(`${evidence}/zoom-out-frames.json`, JSON.stringify(frames, null, 2));
      const last = frames.at(-1);
      assert(last);
      expect(frames[0].width).toBeGreaterThan(last.width);
      expect(last.width).toBeCloseTo(last.backdropWidth, 1);
      for (const axis of ['x', 'y', 'width', 'height'] as const) {
        const direction = Math.sign(frames[0][axis] - last[axis]);
        const reversals = frames.slice(1).filter((frame, index) => {
          const movement = frame[axis] - frames[index][axis];
          return direction ? direction * movement > 0 : movement !== 0;
        });
        expect(reversals, `${axis} reversed`).toEqual([]);
      }
      expect(new Set(frames.map(frame => frame.viewport)).size).toBe(1);
    } finally {
      if (evidence) await context.tracing.stop({ path: `${evidence}/zoom-out-listening.zip` });
      await context.close();
    }
  } finally {
    await browser.close();
  }
}, 25_000);

test('autoplay keeps painting the same project image through beats and a reader update', async () => {
  const browser = await engine.launch(withMutedAudio({ headless: true }));
  const evidence = process.env.NOUS_IMAGE_LIFECYCLE_EVIDENCE;
  try {
    const context = await browser.newContext({
      viewport: { width: 1000, height: 820 },
      recordVideo: evidence ? { dir: evidence } : undefined,
    });
    if (evidence)
      await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    const page = await context.newPage();
    const requestTokens: string[] = [];
    try {
      await watchAnnotationBeats(page);
      await openLesson(page, requestTokens);
      await waitForImages(page);
      const first = await page.locator(raster).elementHandle();
      const href = await first.getAttribute('href');
      const pdf = page.locator('img[alt="Persisted PDF figure"]');
      const firstPdf = await pdf.elementHandle();
      const pdfSrc = await firstPdf.getAttribute('src');
      await expectPainted(page);
      await waitForBeat(page, 'First subnet');
      expect(await page.locator(raster).evaluate((node, initial) => node === initial, first)).toBe(
        true
      );
      await expectPainted(page);
      await page.getByRole('button', { name: 'Refresh reader' }).click();
      await page.locator('output').getByText('1').waitFor();
      await waitForBeat(page, 'Second subnet');
      await expectPainted(page);
      expect(await page.locator(raster).evaluate((node, initial) => node === initial, first)).toBe(
        true
      );
      expect(await page.locator(raster).getAttribute('href')).toBe(href);
      expect(await pdf.evaluate((node, initial) => node === initial, firstPdf)).toBe(true);
      expect(await pdf.getAttribute('src')).toBe(pdfSrc);
      expect(requestTokens).toHaveLength(1);
    } finally {
      if (evidence)
        await context.tracing.stop({ path: `${evidence}/${engine.name()}-autoplay.zip` });
      await context.close();
    }
  } finally {
    await browser.close();
  }
}, 25_000);

test('reopening the lesson reuses one authenticated response for the scene and PDF figure', async () => {
  const browser = await engine.launch(withMutedAudio({ headless: true }));
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 820 } });
    const requestTokens: string[] = [];
    await openLesson(page, requestTokens);
    await waitForImages(page);
    const firstUrl = await page.locator('img[alt="Persisted PDF figure"]').getAttribute('src');
    await page.getByRole('button', { name: 'Close lesson' }).click();
    await page.locator(raster).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Reopen lesson' }).click();
    await page.locator('img[alt="Persisted PDF figure"][aria-busy="false"]').waitFor({
      state: 'attached',
    });
    await expectPainted(page);
    expect(requestTokens).toHaveLength(1);
    expect(await page.locator('img[alt="Persisted PDF figure"]').getAttribute('src')).toBe(
      firstUrl
    );
  } finally {
    await browser.close();
  }
}, 25_000);

test('an equivalent reader update retries an image after a failed request', async () => {
  const browser = await engine.launch(withMutedAudio({ headless: true }));
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 820 } });
    const requestTokens: string[] = [];
    let storageUnavailable = true;
    await openLesson(page, requestTokens, { storageUnavailable: () => storageUnavailable });
    await page.locator('.image-annotation-unavailable').waitFor();
    const failedAttempts = requestTokens.length;
    storageUnavailable = false;
    await page.getByRole('button', { name: 'Refresh reader' }).click();
    await waitForImages(page);
    expect(requestTokens).toHaveLength(failedAttempts + 1);
  } finally {
    await browser.close();
  }
}, 25_000);

test.each([
  { title: 'desktop light', width: 1000, height: 820, query: '?raster' },
  { title: 'phone dark', width: 390, height: 844, query: '?raster&dark' },
])('shows and opens durable raster credits on $title', async ({ width, height, query }) => {
  const browser = await engine.launch(withMutedAudio({ headless: true }));
  try {
    const page = await browser.newPage({ viewport: { width, height } });
    const requestTokens: string[] = [];
    await openLesson(page, requestTokens, { query });
    const figure = page.locator('figure').filter({
      has: page.getByRole('img', { name: 'Standard lesson diagram' }),
    });
    const generatedCredit = figure.getByText('AI illustration', { exact: true });
    await generatedCredit.scrollIntoViewIfNeeded();
    expect(await generatedCredit.isVisible()).toBe(true);
    const evidence = process.env.NOUS_IMAGE_LIFECYCLE_EVIDENCE;
    if (evidence) {
      await figure.screenshot({ path: `${evidence}/raster-ai-${width}.png` });
    }

    await page.getByRole('button', { name: 'Refresh reader' }).click();
    const credit = figure.getByRole('button', { name: 'Attribuzione dell’immagine' });
    await credit.scrollIntoViewIfNeeded();
    await credit.click();
    const source = figure.getByRole('link', { name: 'Synthetic network diagram · Commons' });
    expect(await source.isVisible()).toBe(true);
    expect(await source.getAttribute('href')).toBe(
      'https://commons.wikimedia.org/wiki/File:Synthetic.png'
    );
    if (evidence) {
      await figure.screenshot({ path: `${evidence}/raster-commons-${width}.png` });
    }
    expect(requestTokens).toHaveLength(1);
  } finally {
    await browser.close();
  }
}, 25_000);
