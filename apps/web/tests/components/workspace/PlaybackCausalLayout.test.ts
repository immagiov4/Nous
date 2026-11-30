import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, expect, inject, test } from 'vitest';
import { withMutedAudio } from '../../../../../scripts/development/browser-audio';

let browser: Browser;
let baseUrl: string;

beforeAll(async () => {
  baseUrl = inject('browserFixtureUrl');
  browser = await chromium.launch(withMutedAudio({ headless: true }));
});

afterAll(async () => {
  await browser?.close();
});

const formulaViewports = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

test.each([
  { width: 1440, height: 900, mobile: false, paired: false },
  { width: 1440, height: 900, mobile: false, paired: true },
  { width: 390, height: 844, mobile: true, paired: false },
])('contains concept-grid math at $width px (paired=$paired)', async ({
  width,
  height,
  mobile,
  paired,
}) => {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
  try {
    await page.goto(
      `${baseUrl}tests/fixtures/playbackLayout.html?concept-example=grid-formula&boundary${paired ? '&paired' : ''}`
    );
    const scene = page.locator('.lesson-scene');
    const cards = scene.locator('.concept-grid > .concept');
    const formula = cards.nth(2).locator('.katex-html');
    await formula.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const geometry = await scene.evaluate(element => {
      const edges = (target: Element) => {
        const { left, right, top, bottom } = target.getBoundingClientRect();
        return { left, right, top, bottom };
      };
      const cards = [...element.querySelectorAll('.concept-grid > .concept')];
      return {
        scene: edges(element),
        cards: cards.map(edges),
        math: [...element.querySelectorAll('.katex-html > .base')].map(edges),
      };
    });
    await evidence(page, `concept-grid-formula-${width}-${paired}`);
    expect(geometry.cards).toHaveLength(paired ? 4 : 3);
    expect(geometry.math.length).toBeGreaterThan(0);
    const [first, second, formulaCard, fourth] = geometry.cards;
    if (mobile) {
      expect(geometry.cards.map(card => card.left)).toEqual([first.left, first.left, first.left]);
      expect(second.top).toBeGreaterThanOrEqual(first.bottom);
      expect(formulaCard.top).toBeGreaterThanOrEqual(second.bottom);
    } else {
      expect(second.left).toBeGreaterThanOrEqual(first.right);
      expect(second.top).toBe(first.top);
      if (paired) {
        expect(fourth.left).toBe(second.left);
        expect(fourth.top).toBe(formulaCard.top);
      }
    }
    for (const box of geometry.math) {
      expect(box.left).toBeGreaterThanOrEqual(formulaCard.left);
      expect(box.right).toBeLessThanOrEqual(formulaCard.right);
      expect(box.top).toBeGreaterThanOrEqual(formulaCard.top);
      expect(box.bottom).toBeLessThanOrEqual(formulaCard.bottom);
    }
    for (const box of [...geometry.cards, ...geometry.math]) {
      expect(box.left).toBeGreaterThanOrEqual(geometry.scene.left);
      expect(box.right).toBeLessThanOrEqual(geometry.scene.right);
      expect(box.top).toBeGreaterThanOrEqual(geometry.scene.top);
      expect(box.bottom).toBeLessThanOrEqual(geometry.scene.bottom);
    }
  } finally {
    await page.close();
  }
});

test.each([
  'inline',
  'display',
  'overlap',
  'tall',
  'centered',
])('scrolls only the %s formula on a narrow phone', async mode => {
  const page = await browser.newPage({
    viewport: { width: 320, height: 800 },
    reducedMotion: 'reduce',
  });
  try {
    const modeQuery = mode === 'inline' ? '' : `&${mode}`;
    await page.goto(
      `${baseUrl}tests/fixtures/playbackLayout.html?concept-example=grid-formula${modeQuery}`
    );
    const card = page.locator('.concept-grid > .concept').last();
    const math = card.locator('.katex-html');
    const label = card.locator('strong');
    await math.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const initialLabel = await label.boundingBox();
    await page.keyboard.press('Tab');
    const focused = page.locator(':focus');
    expect(await focused.evaluate(element => !!element.querySelector('.katex-html'))).toBe(true);
    const mathEdges = () =>
      math.evaluate(element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const { left, right } = range.getBoundingClientRect();
        return { left, right };
      });
    const initial = await mathEdges();
    const viewport = await focused.boundingBox();
    if (!viewport) throw new Error('Expected the formula scroll viewport');
    expect(Math.round(initial.left)).toBeGreaterThanOrEqual(Math.round(viewport.x));
    if (mode === 'tall') {
      const numerator = await math.locator('.rule').first().boundingBox();
      if (!numerator) throw new Error('Expected the tall numerator');
      expect(Math.round(numerator.y)).toBeGreaterThanOrEqual(Math.round(viewport.y));
      expect(Math.round(numerator.y + numerator.height)).toBeLessThanOrEqual(
        Math.round(viewport.y + viewport.height)
      );
    }
    if (mode === 'centered') {
      const overlap = await math.locator('.clap .rule').boundingBox();
      if (!overlap) throw new Error('Expected the centered overlap');
      expect(Math.round(overlap.x)).toBeGreaterThanOrEqual(Math.round(viewport.x));
    }
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => focused.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
    await focused.evaluate(element => {
      element.scrollLeft = element.scrollWidth;
    });
    const end = await mathEdges();
    expect(Math.round(end.right)).toBeLessThanOrEqual(Math.round(viewport.x + viewport.width));
    expect(await label.boundingBox()).toEqual(initialLabel);
  } finally {
    await page.close();
  }
});

test.each([
  'tagged',
  'tagged-overlap',
])('keeps a %s equation and its number on their own line in a concept card', async mode => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await page.goto(
      `${baseUrl}tests/fixtures/playbackLayout.html?concept-example=grid-formula&paired&${mode}`
    );
    const detail = page.locator('.concept-grid > .concept').nth(2).locator('p');
    await detail.locator('.katex-html .tag').waitFor();
    await page.evaluate(() => document.fonts.ready);
    const geometry = await detail.evaluate(element => {
      const equation = element.querySelector('.katex-html > .base');
      const number = element.querySelector('.katex-html > .tag');
      if (!equation || !number || !element.firstChild || !element.lastChild) {
        throw new Error('Expected a tagged equation between two text fragments');
      }
      const range = document.createRange();
      range.selectNode(element.firstChild);
      const precedingBottom = range.getBoundingClientRect().bottom;
      range.selectNode(element.lastChild);
      const followingTop = range.getBoundingClientRect().top;
      const { top, bottom, right } = equation.getBoundingClientRect();
      return {
        precedingBottom,
        followingTop,
        top,
        bottom,
        right,
        numberLeft: number.getBoundingClientRect().left,
      };
    });
    expect(Math.round(geometry.top)).toBeGreaterThanOrEqual(Math.round(geometry.precedingBottom));
    expect(Math.round(geometry.followingTop)).toBeGreaterThanOrEqual(Math.round(geometry.bottom));
    expect(geometry.numberLeft).toBeGreaterThanOrEqual(geometry.right);
    if (mode === 'tagged-overlap') {
      const viewport = detail.locator('.scene-math-scroll');
      const prefix = detail.locator('.katex-html .llap .rule');
      const [scrollBounds, prefixBounds] = await Promise.all([
        viewport.boundingBox(),
        prefix.boundingBox(),
      ]);
      if (!scrollBounds || !prefixBounds) throw new Error('Expected the viewport and overlap');
      expect(Math.round(prefixBounds.x)).toBeGreaterThanOrEqual(Math.round(scrollBounds.x));
      expect(await viewport.evaluate(element => element.scrollWidth)).toBeGreaterThan(
        scrollBounds.width
      );
    }
  } finally {
    await page.close();
  }
});

test('keeps reader concept cards in their original tracks when the last card has math', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await page.goto(
      `${baseUrl}tests/fixtures/playbackLayout.html?concept-example=grid-formula&concept-surface=reader`
    );
    const cards = page.locator('.concept-grid > .concept');
    await cards.last().locator('.katex-html').waitFor();
    const tracks = await cards.evaluateAll(elements =>
      elements.map(element => {
        const { x, width } = element.getBoundingClientRect();
        return { x, width };
      })
    );
    expect(tracks).toHaveLength(3);
    expect(tracks[1].x).toBeGreaterThan(tracks[0].x);
    expect(tracks[2]).toEqual(tracks[0]);
  } finally {
    await page.close();
  }
});

test('reaches the scrollable formula by Tab only after its card is revealed', async () => {
  const page = await browser.newPage({
    viewport: { width: 320, height: 800 },
    reducedMotion: 'reduce',
  });
  try {
    await page.goto(
      `${baseUrl}tests/fixtures/playbackLayout.html?concept-example=grid-formula&boundary&reveal`
    );
    const card = page.locator('.concept-grid > .concept').last();
    await card.locator('.katex-html').waitFor({ state: 'attached' });
    await page.evaluate(() => document.fonts.ready);
    const containsFocus = () => card.evaluate(element => element.contains(document.activeElement));
    await page.keyboard.press('Tab');
    expect(await containsFocus()).toBe(false);
    await page.evaluate(() => dispatchEvent(new CustomEvent('concept-seek', { detail: 30 })));
    await card.locator('.katex-html').waitFor();
    await page.keyboard.press('Tab');
    await expect.poll(containsFocus).toBe(true);
  } finally {
    await page.close();
  }
});

test.each(
  formulaViewports.flatMap(viewport => [false, true].map(dark => ({ viewport, dark })))
)('centers arithmetic highlights at $viewport.width px (dark=$dark) without moving the tokens', async ({
  viewport,
  dark,
}) => {
  const context = await browser.newContext({ viewport, colorScheme: dark ? 'dark' : 'light' });
  try {
    const page = await context.newPage();
    await page.goto(
      `${baseUrl}tests/fixtures/playbackLayout.html?formulaPath=arithmetic${dark ? '&dark' : ''}`
    );
    const formula = page.locator('.spotlight-formula');
    await formula.locator('.nous-formula-symbol-term4').waitFor();
    await page.evaluate(() => document.fonts.ready);
    const offsets = new Map<string, number>();
    let positions: number[] | undefined;
    for (let time = 0; time < 30 && offsets.size < 5; time += 0.25) {
      const tokens = await formula.evaluate(async (element, time) => {
        dispatchEvent(new CustomEvent('arithmetic-seek', { detail: time }));
        await new Promise<void>(resolve =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        );
        return [...element.querySelectorAll<HTMLElement>('[class*="nous-formula-symbol-"]')].map(
          term => {
            const atom = term.querySelector(':scope > :not(.mspace)');
            if (!atom) throw new Error('Expected a rendered arithmetic atom');
            const glyph = atom.getBoundingClientRect();
            const highlight = term.getBoundingClientRect();
            return {
              text: atom.textContent,
              x: glyph.x,
              active: getComputedStyle(term).backgroundColor !== 'rgba(0, 0, 0, 0)',
              offset: highlight.x + highlight.width / 2 - (glyph.x + glyph.width / 2),
            };
          }
        );
      }, time);
      expect(tokens.map(token => token.text)).toEqual(['4', '×', '3', '=', '12']);
      const current = tokens.map(token => token.x);
      positions ??= current;
      expect(current).toEqual(positions);
      for (const token of tokens) {
        if (!token.active || offsets.has(token.text)) continue;
        offsets.set(token.text, token.offset);
        if (process.env.FORMULA_EVIDENCE)
          await page.screenshot({
            path: path.join(
              process.env.FORMULA_EVIDENCE,
              `${viewport.width}-${dark}-${offsets.size}.png`
            ),
          });
      }
    }
    expect(Object.fromEntries(offsets)).toEqual({ '4': 0, '×': 0, '3': 0, '=': 0, '12': 0 });
  } finally {
    await context.close();
  }
});

const measureInstrumentBorders = (entries: Element[]) =>
  entries.map(entry => {
    const css = getComputedStyle(entry);
    const box = entry.getBoundingClientRect();
    return {
      label: entry.querySelector('strong')?.textContent,
      description: entry.querySelector('p')?.textContent,
      icon: entry.querySelector('[data-icon]')?.getAttribute('data-icon'),
      sides: ['top', 'right', 'bottom', 'left'].map(side => ({
        side,
        width: css.getPropertyValue(`border-${side}-width`),
        style: css.getPropertyValue(`border-${side}-style`),
        color: css.getPropertyValue(`border-${side}-color`),
        padding: css.getPropertyValue(`padding-${side}`),
      })),
      radius: css.borderTopLeftRadius,
      x: box.x,
      y: box.y,
    };
  });

test.each(
  formulaViewports.flatMap(viewport =>
    [false, true].flatMap(dark =>
      ['playback', 'reader', 'thumbnail'].map(surface => ({ viewport, dark, surface }))
    )
  )
)('outlines every instrument in $surface at $viewport.width px (dark=$dark)', async ({
  viewport,
  dark,
  surface,
}) => {
  const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
  const url = `${baseUrl}tests/fixtures/playbackLayout.html?concept-example=grid&concept-surface=${surface}${dark ? '&dark' : ''}`;
  try {
    await page.goto(url);
    const figure = page.locator('.lesson-scene');
    await figure.locator('h2').waitFor();
    await page.evaluate(() => document.fonts.ready);
    const cards = figure.locator('.parts > .concept');
    const measurements = await cards.evaluateAll(measureInstrumentBorders);
    const fileName = `grid-border-${surface}-${viewport.width}-${dark ? 'dark' : 'light'}`;
    await evidence(page, fileName);
    if (process.env.PHONE_VISUAL_EVIDENCE) {
      await writeFile(
        path.join(process.env.PHONE_VISUAL_EVIDENCE, `${fileName}.json`),
        JSON.stringify(measurements, null, 2)
      );
    }
    expect(measurements.map(({ label, description, icon }) => [label, description, icon])).toEqual([
      ['Thermometer', 'Air temperature', 'temperature'],
      ['Rain gauge', 'Rainfall collected', 'droplet'],
      ['Wind vane', 'Wind direction', 'wind'],
    ]);
    for (const entry of measurements) {
      expect(Number.parseFloat(entry.radius)).toBeGreaterThan(0);
      for (const side of entry.sides) {
        expect(side.style).toBe('solid');
        expect(Number.parseFloat(side.width)).toBeGreaterThan(0);
        expect(Number.parseFloat(side.padding)).toBeGreaterThan(0);
        expect(side.color).toBe(entry.sides[0].color);
        expect(side.color).not.toBe('rgba(0, 0, 0, 0)');
      }
    }
    if (surface === 'playback') {
      await page.goto(`${url}&boundary`);
      await figure.locator('.parts > .concept.motion-target').last().waitFor();
      expect(
        (await cards.evaluateAll(measureInstrumentBorders)).map(({ radius, sides }) => ({
          radius,
          sides,
        }))
      ).toEqual(measurements.map(({ radius, sides }) => ({ radius, sides })));
    }
  } finally {
    await page.close();
  }
});

const sourceAttributeContrast = (source: Element) => {
  const luminance = (color: string) => {
    const [red, green, blue] = (color.match(/[\d.]+/gu) ?? []).map(value => {
      const channel = Number(value) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return red * 0.2126 + green * 0.7152 + blue * 0.0722;
  };
  const label = source.querySelector('dt');
  if (!label) throw new Error('Expected the source attribute label');
  const foreground = luminance(getComputedStyle(label).color);
  const background = luminance(getComputedStyle(source).backgroundColor);
  return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
};

test.each(
  formulaViewports.flatMap(viewport => [false, true].map(dark => ({ viewport, dark })))
)('preserves concept layouts and scope at $viewport.width px (dark=$dark)', async ({
  viewport,
  dark,
}) => {
  const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
  const mobile = viewport.width === 390;
  try {
    for (const variant of ['grid', 'roles', 'featured', 'scope']) {
      await page.goto(
        `${baseUrl}tests/fixtures/playbackLayout.html?concept-example=${variant}${dark ? '&dark' : ''}`
      );
      const host = page.locator('.scene-host');
      await host.locator('h2').waitFor();
      if (variant === 'grid') {
        const entries = host.locator('.parts strong');
        expect(await entries.allTextContents()).toEqual(['Thermometer', 'Rain gauge', 'Wind vane']);
        const [first, second] = await Promise.all([
          entries.nth(0).boundingBox(),
          entries.nth(1).boundingBox(),
        ]);
        expect(first).not.toBeNull();
        expect(second).not.toBeNull();
        if (mobile) expect(second?.y).toBeGreaterThan(first?.y ?? 0);
        else expect(second?.x).toBeGreaterThan(first?.x ?? 0);
      } else if (variant === 'roles') {
        const observer = host.locator('.roles section').first();
        expect(await observer.locator('strong').innerText()).toBe('Observer');
        expect(await observer.locator('p').innerText()).toBe('Identifies birds by sight and sound');
        const icon = await observer.locator('.avatar').boundingBox();
        const name = await observer.locator('strong').boundingBox();
        if (mobile) expect(name?.x).toBeGreaterThan(icon?.x ?? 0);
        else expect(name?.y).toBeGreaterThan(icon?.y ?? 0);
      } else if (variant === 'featured') {
        const profile = host.locator('.source-profile');
        expect(await profile.innerText()).toContain('Field guide');
        const principal = await profile.boundingBox();
        const attributes = await host.locator('dl').boundingBox();
        if (mobile) expect(attributes?.y).toBeGreaterThan(principal?.y ?? 0);
        else expect(attributes?.x).toBeGreaterThan(principal?.x ?? 0);
        expect(
          await host.locator('.source').evaluate(sourceAttributeContrast)
        ).toBeGreaterThanOrEqual(4.5);
      } else {
        const regions = host.locator('.boundary-regions section');
        expect(await regions.locator('h3').allTextContents()).toEqual(['Members', 'Visitors']);
        const outlineStyle = await regions.evaluateAll(sections =>
          sections.map(section => getComputedStyle(section).outlineStyle)
        );
        expect(outlineStyle[0]).toBe('dashed');
        expect(outlineStyle[1]).not.toBe('dashed');
      }
      await evidence(page, `concept-${variant}-${viewport.width}-${dark ? 'dark' : 'light'}`);
    }
  } finally {
    await page.close();
  }
});

test.each(
  ['tall', 'wide', 'square', 'markdown'].flatMap(aspect =>
    [
      { width: 1920, height: 900 },
      { width: 390, height: 844 },
    ].flatMap(viewport => [false, true].map(dark => ({ aspect, viewport, dark })))
  )
)('keeps native formula typography with a $aspect image at $viewport.width px (dark=$dark)', async ({
  aspect,
  viewport,
  dark,
}) => {
  const page = await browser.newPage({ viewport, reducedMotion: 'no-preference' });
  try {
    await page.addInitScript(() => {
      Object.assign(window, { formulaImageShifts: [] });
      new PerformanceObserver(list => {
        const shifts = (window as unknown as { formulaImageShifts: number[] }).formulaImageShifts;
        shifts.push(
          ...list.getEntries().map(entry => (entry as PerformanceEntry & { value: number }).value)
        );
      }).observe({ type: 'layout-shift', buffered: true });
    });
    if (aspect === 'markdown') {
      await page.route('**/synthetic-playback-tall.svg', route =>
        route.fulfill({
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="2400"><rect x="6" y="6" width="228" height="2388" fill="#dbeafe" stroke="#1e40af" stroke-width="12"/></svg>',
        })
      );
    }
    const imageQuery = aspect === 'markdown' ? 'markdown-image' : `image&imageAspect=${aspect}`;
    await page.goto(
      `${baseUrl}tests/fixtures/playbackLayout.html?formulas=5&formulaPath=${imageQuery}${dark ? '&dark' : ''}`
    );
    const imageSelector = aspect === 'markdown' ? '.scene-host p img' : '.scene-host figure img';
    await page.locator(imageSelector).evaluate((image: HTMLImageElement) => image.decode());
    await page.evaluate(() => document.fonts.ready);
    const measured = await page.locator('.scene-host').evaluate(async card => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const image = card.querySelector('img');
      const slot = card.parentElement?.getBoundingClientRect();
      if (!image || !slot) throw new Error('Mixed visual must be mounted');
      const inside = (element: Element) => {
        const box = element.getBoundingClientRect();
        return (
          Math.round(box.left) >= Math.round(slot.left) &&
          Math.round(box.right) <= Math.round(slot.right) &&
          Math.round(box.top) >= Math.round(slot.top) &&
          Math.round(box.bottom) <= Math.round(slot.bottom)
        );
      };
      const formulas = [
        ...card.querySelectorAll<HTMLElement>(':scope > .prose .katex-html > .base'),
      ];
      return {
        formulas: formulas.map(formula => ({
          paintedHeight: formula.getBoundingClientRect().height,
          nativeHeight: formula.offsetHeight,
          inside: inside(formula),
        })),
        image: {
          width: image.getBoundingClientRect().width,
          height: image.getBoundingClientRect().height,
          inside: inside(image),
          objectFit: getComputedStyle(image).objectFit,
          naturalWidth: image.naturalWidth,
          naturalHeight: image.naturalHeight,
        },
        card: { ...card.getBoundingClientRect().toJSON(), inside: inside(card) },
        shifts: (window as unknown as { formulaImageShifts: number[] }).formulaImageShifts,
      };
    });
    if (process.env.NOUS_E2E_DATA) {
      await mkdir(process.env.NOUS_E2E_DATA, { recursive: true });
      await writeFile(
        path.join(process.env.NOUS_E2E_DATA, `formula-${aspect}-${viewport.width}-${dark}.json`),
        JSON.stringify(measured)
      );
    }
    expect(measured.formulas).toHaveLength(5);
    for (const formula of measured.formulas) {
      expect(formula.paintedHeight).toBeCloseTo(formula.nativeHeight, 0);
      expect(formula.inside).toBe(true);
    }
    expect(measured.image.width).toBeGreaterThan(0);
    expect(measured.image.height).toBeGreaterThan(0);
    expect(measured.image.inside && measured.card.inside).toBe(true);
    // Plain Markdown has no intrinsic dimensions to reserve before the image loads.
    if (aspect !== 'markdown')
      expect(measured.shifts.reduce((sum, shift) => sum + shift, 0)).toBe(0);
    if (aspect === 'tall' || aspect === 'markdown')
      expect(measured.image.objectFit).toBe('contain');
    if (viewport.width === 390)
      expect(
        await page.locator('.captions').evaluate(element => getComputedStyle(element).visibility)
      ).toBe('hidden');
    await evidence(page, `formula-${aspect}-${viewport.width}-${dark}`);
  } finally {
    await page.close();
  }
});

test('spaces supplemental formulas even when flex gap is unavailable', async () => {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  try {
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      for (const dark of [false, true]) {
        await page.goto(
          `${baseUrl}tests/fixtures/playbackLayout.html?formulas=5&formulaPath=image${dark ? '&dark' : ''}`
        );
        await page.addStyleTag({
          content: '.scene-host > .prose { gap: normal !important; }',
        });
        const image = page.locator('.scene-host img');
        await image.waitFor();
        await image.evaluate((image: HTMLImageElement) => image.decode());
        await page.evaluate(() => document.fonts.ready);
        const geometry = await page.locator('.scene-host').evaluate(async card => {
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
          const summary = card.querySelector(':scope > .prose');
          const formulas = [...(summary?.querySelectorAll('.katex-display') ?? [])];
          const box = card.getBoundingClientRect();
          const slot = card.parentElement?.getBoundingClientRect();
          if (!slot) throw new Error('Scene slot must exist');
          return {
            count: formulas.length,
            firstGap:
              formulas[1].getBoundingClientRect().left - formulas[0].getBoundingClientRect().right,
            rows: new Set(formulas.map(formula => Math.round(formula.getBoundingClientRect().top)))
              .size,
            fillsWidth: Math.round(box.width) === Math.round(slot.width),
            contentInside: [
              ...formulas.map(formula => formula.querySelector('.katex-html') ?? formula),
              ...card.querySelectorAll('img'),
            ].every(element => {
              const content = element.getBoundingClientRect();
              return (
                content.width > 0 &&
                content.height > 0 &&
                Math.round(content.left) >= Math.round(box.left) &&
                Math.round(content.right) <= Math.round(box.right) &&
                Math.round(content.top) >= Math.round(box.top) &&
                Math.round(content.bottom) <= Math.round(box.bottom)
              );
            }),
            inside:
              Math.round(box.left) >= Math.round(slot.left) &&
              Math.round(box.right) <= Math.round(slot.right) &&
              Math.round(box.top) >= Math.round(slot.top) &&
              Math.round(box.bottom) <= Math.round(slot.bottom),
          };
        });
        expect(geometry.count).toBe(5);
        expect(geometry.firstGap).toBeGreaterThan(0);
        expect(geometry.rows).toBeLessThan(geometry.count);
        expect(geometry.fillsWidth).toBe(true);
        expect(geometry.contentInside).toBe(true);
        expect(geometry.inside).toBe(true);
        if (viewport.width === 390)
          expect(
            await page.locator('.captions').evaluate(e => getComputedStyle(e).visibility)
          ).toBe('hidden');
      }
    }
  } finally {
    await page.close();
  }
});

test.each([
  false,
  true,
])('keeps a compact figure at native size before fitting the card in landscape (dark=%s)', async dark => {
  const page = await browser.newPage({
    viewport: { width: 640, height: 300 },
    reducedMotion: 'reduce',
  });
  try {
    await page.goto(
      `${baseUrl}tests/fixtures/playbackLayout.html?formulas=5&formulaPath=image&imageAspect=compact${dark ? '&dark' : ''}`
    );
    await page.addStyleTag({ content: '.scene-host figure img { width: auto; }' });
    const figure = page.locator('.scene-host figure img');
    await figure.evaluate((image: HTMLImageElement) => image.decode());
    await page.evaluate(() => document.fonts.ready);
    const naturalImageHeight = await figure.evaluate(
      (image: HTMLImageElement) => image.naturalHeight
    );
    await expect
      .poll(() => figure.evaluate((image: HTMLImageElement) => image.offsetHeight))
      .toBe(naturalImageHeight);
    await page.setViewportSize({ width: 640, height: 250 });
    await expect
      .poll(() => page.locator('.scene-fit').evaluate(slot => slot.clientHeight))
      .toBe(250);
    const geometry = await figure.evaluate((image: HTMLImageElement) => {
      const card = image.closest<HTMLElement>('.scene-host');
      const slot = card?.parentElement;
      if (!card || !slot) throw new Error('Expected a fitted playback card');
      return {
        cardHeight: card.offsetHeight,
        slotHeight: slot.clientHeight,
        paintedCardHeight: card.getBoundingClientRect().height,
        imageHeight: image.offsetHeight,
      };
    });
    expect(geometry.cardHeight).toBeGreaterThan(geometry.slotHeight);
    expect(geometry.imageHeight, JSON.stringify(geometry)).toBe(naturalImageHeight);
    expect(geometry.paintedCardHeight).toBeCloseTo(geometry.slotHeight, 0);
    expect(
      await page.locator('.captions').evaluate(element => getComputedStyle(element).visibility)
    ).toBe('hidden');
    await evidence(page, `formula-landscape-${dark ? 'dark' : 'light'}`);
  } finally {
    await page.close();
  }
});

test('keeps the save action at its approved size when a scene is fitted on desktop or touch screens', async () => {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  try {
    let reference: { width: number; height: number } | undefined;
    for (const viewport of formulaViewports) {
      await page.setViewportSize(viewport);
      await page.goto(
        `${baseUrl}tests/fixtures/playbackLayout.html?saveVisual=1&formulas=1&formulaPath=wide-scene`
      );
      const host = page.locator('.scene-host');
      await host.waitFor();
      await page.waitForFunction(
        () => !!document.querySelector('.scene-fit')?.getAttribute('style')
      );
      expect(await page.locator('.playback-visual-action button').count()).toBe(0);
      await host.hover();
      const button = page.locator('.playback-visual-action button');
      await button.waitFor();
      await page.evaluate(() => document.fonts.ready);
      const size = await button.boundingBox();
      if (!size) throw new Error('Save action must be visible');
      const scale = await page
        .locator('.scene-fit')
        .evaluate(slot => Number((slot as HTMLElement).style.getPropertyValue('--scene-scale')));
      expect(scale).toBeLessThan(1);
      if (reference) {
        expect(size.width).toBeCloseTo(reference.width, 0);
        expect(size.height).toBeCloseTo(reference.height, 0);
      }
      reference = size;
      const center = await host.boundingBox();
      if (!center) throw new Error('Visual must be visible');
      expect(size.x + size.width / 2).toBeCloseTo(center.x + center.width / 2, 0);
      await evidence(page, `save-fitted-${viewport.width}`);
      await page.mouse.move(0, 0);
      await button.waitFor({ state: 'detached' });
    }
  } finally {
    await page.close();
  }
});
for (const viewport of formulaViewports) {
  test.each([
    'plain',
    'inline',
    'inherited',
    'cards',
    'aligned',
    'fallback',
    'scene',
    'wide-scene',
    'stored',
  ])(`uses the existing large formula geometry for %s at ${viewport.width}px`, async formulaPath => {
    const page = await browser.newPage({ viewport });
    try {
      await page.goto(
        `${baseUrl}tests/fixtures/playbackLayout.html?formulas=1&formulaPath=${formulaPath}`
      );
      const host = page.locator('.scene-host:not([data-exiting])');
      const formula = host.locator('.katex:not(.spotlight-symbol .katex)');
      await formula.waitFor();
      await page.waitForFunction(() =>
        document
          .querySelector('.scene-host:not([data-exiting])')
          ?.classList.contains('lesson-player-formula')
      );
      expect(await host.locator('.katex-error').count()).toBe(0);
      expect(await host.innerText()).not.toMatch(/\\(?:mathbf|omega)/);
      const size = await formula.evaluate(formula => {
        const actual = formula.getBoundingClientRect();
        const reference = formula.cloneNode(true) as HTMLElement;
        reference.style.fontSize = getComputedStyle(formula).getPropertyValue('--symbol-size');
        formula.after(reference);
        const expected = reference.getBoundingClientRect();
        reference.remove();
        return {
          width: actual.width,
          height: actual.height,
          expectedWidth: expected.width,
          expectedHeight: expected.height,
        };
      });
      expect(Math.round(size.width)).toBeGreaterThanOrEqual(Math.round(size.expectedWidth));
      expect(Math.round(size.height)).toBeGreaterThanOrEqual(Math.round(size.expectedHeight));
      const bounds = await formula.locator('.katex-html').evaluate(glyph => {
        const host = glyph.closest('.scene-host');
        if (!host) throw new Error('Formula must belong to the visual area');
        const actual = glyph.getBoundingClientRect();
        const available = host.getBoundingClientRect();
        return {
          left: actual.left,
          right: actual.right,
          hostLeft: available.left,
          hostRight: available.right,
        };
      });
      expect(Math.round(bounds.left)).toBeGreaterThanOrEqual(Math.round(bounds.hostLeft));
      expect(Math.round(bounds.right)).toBeLessThanOrEqual(Math.round(bounds.hostRight));
    } finally {
      await page.close();
    }
  });
}

test('retains the three-formula list and proportional explanation text', async () => {
  const page = await browser.newPage();
  try {
    for (const viewport of formulaViewports) {
      await page.setViewportSize(viewport);
      await page.goto(`${baseUrl}tests/fixtures/playbackLayout.html?formulas=3`);
      await page.locator('.type-parts .concept p').first().waitFor();
      expect(await page.locator('.scene-host .katex').count()).toBe(3);
      expect(await page.locator('.scene-host .type-parts .concept').count()).toBe(3);
      const fonts = await page
        .locator('.type-parts .concept p')
        .evaluateAll(paragraphs =>
          paragraphs.map(paragraph => getComputedStyle(paragraph).fontFamily)
        );
      expect(fonts.every(font => !font.includes('monospace'))).toBe(true);
    }
  } finally {
    await page.close();
  }
});

test('paints each new caption with its ready scene and retires the previous motion clock', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto(`${baseUrl}tests/fixtures/playbackLayout.html?boundary`);
    await page.locator('.scene-host > *').waitFor();
    for (let transition = 0; transition < 6; transition++) {
      const frames = await page.evaluate(
        () =>
          new Promise<boolean[]>(resolve => {
            const previousCaption = document.querySelector('.caption-page');
            const scenes: boolean[] = [];
            const observe = () => {
              if (document.querySelector('.caption-page') !== previousCaption)
                scenes.push(Boolean(document.querySelector('.scene-host')?.firstElementChild));
              if (scenes.length === 4) resolve(scenes);
              else requestAnimationFrame(observe);
            };
            requestAnimationFrame(observe);
            // Audio position updates arrive asynchronously, outside a discrete input event.
            setTimeout(() => dispatchEvent(new Event('playback-next')), 0);
          })
      );
      expect(frames).toEqual([true, true, true, true]);
    }
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

for (const type of ['flowchart', 'sequence', 'journey', 'bars']) {
  test(`keeps the nested ${type} drawing and caption position across equivalent snapshots`, async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(`${baseUrl}tests/fixtures/playbackLayout.html?snapshot&type=${type}`);
      const drawing = page.locator('.scene .visual-content svg').first();
      await drawing.waitFor();
      // Drawing can finish before the captions restore their position after layout measurement.
      await page.evaluate(async () => {
        await document.fonts.ready;
      });
      await page.waitForFunction(
        () => (document.querySelector<HTMLElement>('.caption-page')?.scrollTop ?? 0) > 0
      );
      const result = await page.evaluate(async () => {
        const graphic = document.querySelector('.scene .visual-content svg');
        const paragraph = document.querySelector<HTMLElement>('.caption-page');
        if (!graphic || !paragraph) throw new Error('Drawing and captions must exist');
        const scroll = paragraph.scrollTop;
        const host = document.querySelector('.scene-host');
        if (!host) throw new Error('Scene host must exist');
        const removed: Node[] = [];
        const recordRemovals = (records: MutationRecord[]) => {
          for (const record of records) removed.push(...record.removedNodes);
        };
        const observer = new MutationObserver(recordRemovals);
        observer.observe(host, {
          childList: true,
          subtree: true,
        });
        dispatchEvent(new Event('playback-snapshot'));
        for (let frame = 0; frame < 4; frame++) await new Promise(requestAnimationFrame);
        recordRemovals(observer.takeRecords());
        observer.disconnect();
        return {
          retained: document.querySelector('.scene .visual-content svg') === graphic,
          removed: removed.some(node => node === graphic || node.contains(graphic)),
          scrollBefore: scroll,
          scrollAfter: document.querySelector<HTMLElement>('.caption-page')?.scrollTop,
        };
      });
      expect(result.retained).toBe(true);
      expect(result.removed).toBe(false);
      expect(result.scrollBefore).toBeGreaterThan(0);
      expect(result.scrollAfter).toBe(result.scrollBefore);
      const original = await drawing.elementHandle();
      await page.evaluate(() => dispatchEvent(new Event('playback-scene-change')));
      await page.waitForFunction(
        () => document.querySelector('.scene h2')?.textContent === 'Nuovo contenuto'
      );
      await page.waitForFunction(element => !element?.isConnected, original);
      await drawing.waitFor();
      expect(await page.locator('.scene h2').textContent()).toBe('Nuovo contenuto');
    } finally {
      await page.close();
    }
  });
}

async function expectConnectedCards(page: Page) {
  await page.waitForFunction(() => {
    const flow = document.querySelector<HTMLElement>('.causal-grid');
    if (!flow) return false;
    const cards = [...flow.querySelectorAll<HTMLElement>(':scope > .cause')];
    const paths = [...document.querySelectorAll<SVGPathElement>('.causal-flow .causal-connection')];
    if (paths.length !== cards.length - 1) return false;
    const stroke = Number.parseFloat(getComputedStyle(flow).getPropertyValue('--connector-width'));
    return paths.every((path, index) => {
      const from = cards[index];
      const to = cards[index + 1];
      const sameRow = from.offsetTop === to.offsetTop;
      const start = {
        x: from.offsetLeft + (sameRow ? from.offsetWidth : from.offsetWidth / 2),
        y: from.offsetTop + (sameRow ? from.offsetHeight / 2 : from.offsetHeight),
      };
      const end = {
        x: to.offsetLeft + (sameRow ? 0 : to.offsetWidth / 2),
        y: to.offsetTop + (sameRow ? to.offsetHeight / 2 : 0),
      };
      const first = path.getPointAtLength(0);
      // The routed line ends before the separate arrowhead subpath begins.
      const distance = Math.abs(end.x - start.x) + Math.abs(end.y - start.y);
      const last = path.getPointAtLength(distance);
      return (
        Math.abs(first.x - start.x) <= stroke &&
        Math.abs(first.y - start.y) <= stroke &&
        Math.abs(last.x - end.x) <= stroke &&
        Math.abs(last.y - end.y) <= stroke
      );
    });
  });
}

async function openOnset(mode = '') {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'no-preference',
  });
  await page.goto(`${baseUrl}tests/fixtures/playbackOnset.html?mode=${mode}`);
  return page;
}

test('finishes voice cue fades at word start while paragraph fill leads by 600 ms', async () => {
  const page = await openOnset();
  try {
    await page.locator('[data-motion-id]').first().waitFor({ state: 'attached' });
    expect(
      await page.locator('.scene').evaluate(element => getComputedStyle(element).animationDuration)
    ).toBe('0.18s');
    const result = await page.evaluate(async () => {
      const controls = window as unknown as { setPlaybackTime: (time: number) => void };
      const frame = () => new Promise(requestAnimationFrame);
      const words = [...document.querySelectorAll<HTMLElement>('.caption-word')];
      const reveal = document.querySelector<HTMLElement>('[data-motion-id="item:0"]');
      const focus = document.querySelector<HTMLElement>('[data-motion-id="item:1"]');
      const paragraph = document.querySelector<HTMLElement>('.caption-page');
      if (!reveal || !focus || !paragraph) throw new Error('Playback cue targets must exist');
      controls.setPlaybackTime(1);
      await frame();
      await frame();
      const captionOpacity = Number(words[0].style.opacity);
      const before = {
        opacity: Number(getComputedStyle(reveal).opacity),
        emphasis: Number(focus.style.getPropertyValue('--motion-emphasis')),
      };
      controls.setPlaybackTime(1.65);
      await frame();
      await frame();
      const duringFade = {
        opacity: Number(getComputedStyle(reveal).opacity),
        emphasis: Number(focus.style.getPropertyValue('--motion-emphasis')),
      };
      controls.setPlaybackTime(2);
      await frame();
      await frame();
      return {
        before,
        duringFade,
        atWordStart: {
          opacity: Number(getComputedStyle(reveal).opacity),
          emphasis: Number(focus.style.getPropertyValue('--motion-emphasis')),
        },
        captionOpacity,
      };
    });
    expect(result.before).toEqual({ opacity: 0, emphasis: 0 });
    expect(result.duringFade.opacity).toBeCloseTo(0.5);
    expect(result.duringFade.emphasis).toBeGreaterThan(0);
    expect(result.duringFade.emphasis).toBeLessThan(1);
    expect(result.atWordStart).toEqual({ opacity: 1, emphasis: 1 });
    expect(result.captionOpacity).toBeCloseTo(0.9);
  } finally {
    await page.close();
  }
});

test.each(['path', 'formula'])('starts %s cues on the voice clock', async mode => {
  const page = await openOnset(mode);
  try {
    await page.locator('.scene').waitFor({ state: 'attached' });
    const state = await page.evaluate(async () => {
      const controls = window as unknown as { setPlaybackTime: (time: number) => void };
      const frame = () => new Promise(requestAnimationFrame);
      controls.setPlaybackTime(1.99);
      await frame();
      await frame();
      const before = {
        step: document.querySelector('[data-stop="1"]')?.classList.contains('current') ?? false,
        symbol:
          document.querySelector('[data-formula-symbol]')?.getAttribute('data-active') === 'true',
      };
      controls.setPlaybackTime(2);
      await frame();
      await frame();
      const stop = document.querySelector<HTMLElement>('[data-stop="1"]');
      return {
        before,
        step: stop?.classList.contains('current') ?? false,
        transition: stop ? getComputedStyle(stop).transitionDuration : null,
        symbol:
          document.querySelector('[data-formula-symbol]')?.getAttribute('data-active') === 'true',
        definitionVisible: document.querySelector('dd')?.hidden === false,
      };
    });
    if (mode === 'path') {
      expect(state.before.step).toBe(false);
      expect(state.step).toBe(true);
      expect(state.transition?.split(',').some(duration => duration.trim() === '0.3s')).toBe(true);
    } else {
      expect(state.before.symbol).toBe(false);
      expect(state.symbol).toBe(true);
      expect(state.definitionVisible).toBe(true);
    }
  } finally {
    await page.close();
  }
});

test('selects sourced formula cards on the voice clock after forward and backward seeks', async () => {
  const page = await openOnset('cards');
  try {
    await page.locator('.scene-host annotation').waitFor({ state: 'attached' });
    const cards = await page.evaluate(async () => {
      const controls = window as unknown as { setPlaybackTime: (time: number) => void };
      const selected: (string | null | undefined)[] = [];
      for (const time of [1.99, 2.01, 7.99, 8.01, 2.01]) {
        controls.setPlaybackTime(time);
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        selected.push(
          document.querySelector('.scene-host:not([data-exiting]) annotation')?.textContent
        );
      }
      return selected;
    });
    expect(cards).toEqual(['a', 'b', 'b', 'a', 'b']);
  } finally {
    await page.close();
  }
});

test('keeps an unprepared passage empty beside its captions', async () => {
  const page = await openOnset('fallback');
  try {
    await page.locator('.scene-host').waitFor({ state: 'attached' });
    expect(await page.locator('.scene-host').textContent()).toBe('');
    expect(await page.locator('.scene-host').getAttribute('aria-hidden')).toBe('true');
    expect(await page.locator('.captions').textContent()).toContain('Uno');
  } finally {
    await page.close();
  }
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`fits an ordered causal grid and its row-turn connectors at ${viewport.width}x${viewport.height}`, async () => {
    const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
    try {
      await page.goto(`${baseUrl}tests/fixtures/playbackLayout.html`);
      await page.locator('.cause').first().waitFor();
      const layout = await page.evaluate(() => {
        const slot = document.querySelector('.scene-fit');
        const caption = document.querySelector('.captions');
        if (!slot || !caption) throw new Error('Playback stage must exist');
        const cards = [...document.querySelectorAll('.causal > .cause')];
        const [slotBounds, captionBounds, ...cardBounds] = [slot, caption, ...cards].map(
          element => {
            const r = element.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
          }
        );
        return {
          slot: slotBounds,
          caption: captionBounds,
          cards: cards.map((card, index) => ({
            ...cardBounds[index],
            label: card.querySelector('strong')?.textContent,
            number: card.querySelector('.step-index')?.textContent,
          })),
        };
      });
      expect(layout.cards.map(card => card.label)).toEqual([
        'Sorgente C',
        'Libreria C',
        'ABI del kernel',
        'Kernel Linux',
      ]);
      if (viewport.width === 1440) {
        expect(layout.cards[2].top).toBeGreaterThan(layout.cards[0].bottom);
        expect(layout.cards[0].top).toBe(layout.cards[1].top);
        expect(layout.cards[2].top).toBe(layout.cards[3].top);
        expect(layout.caption.right).toBeLessThan(layout.slot.left);
      } else {
        for (let index = 1; index < layout.cards.length; index++) {
          expect(layout.cards[index].top).toBeGreaterThan(layout.cards[index - 1].bottom);
        }
      }
      expect(layout.cards.map(card => card.number)).toEqual(['01', '02', '03', '04']);
      await expectConnectedCards(page);
      const paths = await page
        .locator('.causal-connection')
        .evaluateAll(elements => elements.map(element => element.getAttribute('d')));
      expect(paths).toHaveLength(3);
      // The second connection must turn down and across to the third card on desktop.
      expect(paths[1]).toContain('V');
      for (const card of layout.cards) {
        expect(card.left).toBeGreaterThanOrEqual(layout.slot.left);
        expect(card.right).toBeLessThanOrEqual(layout.slot.right);
        expect(card.top).toBeGreaterThanOrEqual(layout.slot.top);
        expect(card.bottom).toBeLessThanOrEqual(layout.slot.bottom);
      }
      await page.setViewportSize(
        viewport.width === 1440 ? { width: 390, height: 844 } : { width: 1440, height: 900 }
      );
      await expectConnectedCards(page);
    } finally {
      await page.close();
    }
  });
}

function iconsLoaded() {
  return [...document.querySelectorAll<HTMLElement>('.meaning-icon')].every(icon =>
    icon instanceof SVGElement
      ? icon.childElementCount > 0
      : decodeURIComponent(icon.style.getPropertyValue('--icon-url')).includes('/>')
  );
}

async function openCard(kind: string) {
  const page = await browser.newPage({ viewport: { width: 412, height: 915 } });
  await page.goto(`${baseUrl}tests/fixtures/playbackLayout.html?case=${kind}`);
  await page.locator('.scene-host').waitFor({ state: 'attached' });
  await page.evaluate(() => document.fonts.ready);
  if (['steps', 'comparison'].includes(kind)) {
    await page.locator('.motion-target').first().waitFor();
  }
  await page.waitForFunction(iconsLoaded);
  return page;
}

for (const width of [412, 1440]) {
  for (const kind of ['prices', 'dense']) {
    test(`card followup: ${kind} at ${width}px`, async () => {
      const page = await browser.newPage({
        viewport: { width, height: 1000 },
        reducedMotion: 'reduce',
      });
      try {
        await page.goto(`${baseUrl}tests/fixtures/playbackLayout.html?case=${kind}`);
        await page.locator('.scene-host h2').waitFor();
        await page.evaluate(() => document.fonts.ready);
        if (kind === 'prices') {
          expect(await page.locator('.scene-host h2').textContent()).toBe(
            '$5 today and $10 tomorrow'
          );
          expect(await page.locator('.scene-host').innerText()).toContain(
            'Budget: $15 now and $20 later.'
          );
          expect(await page.locator('.scene-host').innerText()).toContain(
            '$25 today and $30 tomorrow'
          );
          expect(await page.locator('.scene-host .katex math').count()).toBe(2);
        } else {
          await page.locator('.data-chart svg').waitFor();
          const labels = await page
            .locator('[aria-label="y-axis tick label"] text')
            .evaluateAll(nodes =>
              nodes.map(node => {
                const box = node.getBoundingClientRect();
                return {
                  text: [...node.querySelectorAll('tspan')].map(line => line.textContent).join(' '),
                  top: box.top,
                  bottom: box.bottom,
                };
              })
            );
          expect(labels.map(label => label.text)).toEqual(
            Array.from({ length: 6 }, (_, index) => `Persona del gruppo numero ${index + 1}`)
          );
          for (let index = 1; index < labels.length; index++) {
            expect(labels[index].top).toBeGreaterThan(labels[index - 1].bottom);
          }
        }
        await evidence(page, `${kind}-${width}`);
      } finally {
        await page.close();
      }
    });
  }
}
async function evidence(page: Page, name: string) {
  const directory = process.env.PHONE_VISUAL_EVIDENCE;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.waitForFunction(iconsLoaded);
  await page.screenshot({ path: path.join(directory, `${name}.png`) });
}

test('1: an unresolved historical PDF reference yields its prepared scene after reload', async () => {
  const page = await openCard('missing');
  try {
    expect(await page.locator('.scene-host').innerText()).not.toContain('PDF_IMAGE');
    expect(await page.locator('.scene-host h2').textContent()).toBe('Una scena disponibile');
    await page.reload();
    await page.locator('.scene-host h2').waitFor();
    expect(await page.locator('.scene-host h2').textContent()).toBe('Una scena disponibile');
    await evidence(page, '01-immagine-assente');
  } finally {
    await page.close();
  }
});

test.each([
  'available',
  'broken',
])('1: presents an %s image or its stable unavailable placeholder', async imageState => {
  const page = await openCard(`missing&asset=${imageState}`);
  try {
    if (imageState === 'available') {
      await expect
        .poll(() =>
          page.locator('.scene-host img').evaluate((img: HTMLImageElement) => img.naturalWidth)
        )
        .toBe(180);
      expect(await page.locator('.scene-host img').getAttribute('alt')).toBe('Figura di esempio');
    } else if (imageState === 'broken') {
      await page.locator('[role="img"]').waitFor();
    } else {
      await page.locator('.scene-host h2').waitFor();
      expect(await page.locator('.scene-host h2').textContent()).toBe('Una scena disponibile');
    }
    expect(await page.locator('.scene-host').innerText()).not.toContain('PDF_IMAGE');
  } finally {
    await page.close();
  }
});

test('2: matrix scene cells render authored math through KaTeX', async () => {
  const page = await openCard('math');
  try {
    expect(await page.locator('.scene-host td .katex math').count()).toBe(4);
    expect(
      (await page.locator('.scene-host td .katex-html').allTextContents()).map(text =>
        text.replaceAll('\u200b', '')
      )
    ).toEqual(['x', 'ω11', 'h=Ωx', 'b']);
    await evidence(page, '02-formule-matrici');
  } finally {
    await page.close();
  }
});

test('1: a historical image-only preparation stays empty while no replacement is available', async () => {
  const page = await openCard('missing&historical');
  try {
    const card = await page.locator('.scene-host').innerText();
    expect(card).toBe('');
    expect(await page.locator('.captions').textContent()).toContain('In una situazione ambigua');
    expect(card).not.toContain('PDF_IMAGE');
    expect(card).not.toContain('Un esempio visivo');
    expect(card).not.toContain('Figura di esempio');
    expect(card).not.toContain('Una figura');
    await evidence(page, '01-immagine-assente');
  } finally {
    await page.close();
  }
});

test('3: step connectors join badge centers, ending at the next badge', async () => {
  const page = await openCard('steps');
  try {
    const geometry = await page.locator('.steps li').evaluateAll(rows =>
      rows.slice(0, -1).map((row, index) => {
        const style = getComputedStyle(row, '::before');
        const box = row.getBoundingClientRect();
        const badgeElement = row.querySelector('.step-index');
        const nextElement = rows[index + 1].querySelector('.step-index');
        if (!badgeElement || !nextElement) throw new Error('Both step badges must exist');
        const badge = badgeElement.getBoundingClientRect();
        const next = nextElement.getBoundingClientRect();
        const scale = box.width / (row as HTMLElement).offsetWidth;
        return {
          centerError:
            box.left + Number.parseFloat(style.left) * scale - (badge.left + badge.width / 2),
          endError:
            box.top +
            (Number.parseFloat(style.top) + Number.parseFloat(style.height)) * scale -
            next.top,
        };
      })
    );
    for (const row of geometry) {
      expect(Math.abs(row.centerError)).toBeLessThanOrEqual(1);
      expect(Math.abs(row.endError)).toBeLessThanOrEqual(1);
    }
    await evidence(page, '03-collegamenti-passaggi');
  } finally {
    await page.close();
  }
});

test('4: verdict titles have the same icon spacing as their item rows', async () => {
  const page = await openCard('comparison');
  try {
    const gaps = await page.locator('.groups section').evaluateAll(groups =>
      groups.map(group => {
        const heading = group.querySelector('h3');
        const row = group.querySelector('li');
        if (!heading || !row) throw new Error('Group heading and row must exist');
        const gap = (element: Element) => {
          const text = element.querySelector('span:last-child');
          const icon = element.querySelector('.meaning-icon');
          if (!text || !icon) throw new Error('Icon and text must exist');
          return text.getBoundingClientRect().left - icon.getBoundingClientRect().right;
        };
        return { title: gap(heading), item: gap(row) };
      })
    );
    for (const gap of gaps) {
      expect(gap.title).toBeGreaterThan(0);
      expect(Math.abs(gap.title - gap.item)).toBeLessThanOrEqual(1);
    }
    await evidence(page, '04-spaziatura-confronto');
  } finally {
    await page.close();
  }
});

test('5: long bar labels remain fully inside the phone chart', async () => {
  const page = await openCard('bars');
  try {
    await page.locator('.data-chart svg').waitFor();
    const labels = await page
      .locator('.data-chart svg [aria-label="y-axis tick label"] text')
      .evaluateAll(nodes =>
        nodes.map(node => {
          const box = node.getBoundingClientRect();
          const svg = node.closest('svg');
          if (!svg) throw new Error('Chart label must belong to SVG');
          const chart = svg.getBoundingClientRect();
          const lines = [...node.querySelectorAll('tspan')];
          return {
            text: lines.length ? lines.map(line => line.textContent).join(' ') : node.textContent,
            left: box.left - chart.left,
            right: chart.right - box.right,
          };
        })
      );
    expect(labels.map(label => label.text?.replaceAll('\n', ' '))).toEqual([
      'Persona della maggioranza',
      'Persona percepita straniera',
    ]);
    for (const label of labels) {
      expect(label.left).toBeGreaterThanOrEqual(0);
      expect(label.right).toBeGreaterThanOrEqual(0);
    }
    await evidence(page, '05-etichette-grafico');
  } finally {
    await page.close();
  }
});

test.each([768, 1440])('retains complete scene fitting at %s px', async width => {
  const page = await browser.newPage({ viewport: { width, height: 1000 } });
  try {
    for (const kind of ['missing', 'math', 'steps', 'comparison', 'bars']) {
      await page.goto(`${baseUrl}tests/fixtures/playbackLayout.html?case=${kind}`);
      await page.locator('.scene-host h2').waitFor();
      if (kind === 'bars') await page.locator('.data-chart svg').waitFor();
      const bounds = await page.locator('.scene-host').evaluate(async card => {
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        const box = card.getBoundingClientRect();
        return { left: box.left, right: box.right, width: box.width };
      });
      expect(bounds.width).toBeGreaterThan(0);
      expect(bounds.left).toBeGreaterThanOrEqual(-1);
      expect(bounds.right).toBeLessThanOrEqual(width + 1);
    }
  } finally {
    await page.close();
  }
});

for (const width of [1440, 412]) {
  test(`decision options have no enclosing border at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    try {
      await page.goto(`${baseUrl}tests/fixtures/playbackLayout.html?case=decision`);
      const options = page.locator('.decision .groups');
      await options.waitFor();
      expect(await options.locator('section').count()).toBe(2);
      expect(
        await options.evaluate(element => {
          const style = getComputedStyle(element);
          return [
            style.borderTopWidth,
            style.borderRightWidth,
            style.borderBottomWidth,
            style.borderLeftWidth,
          ];
        })
      ).toEqual(['0px', '0px', '0px', '0px']);
      expect(await page.locator('.scene-intro').count()).toBe(0);
      expect(await page.locator('.decision-question').innerText()).toBe(
        'Le ragioni sostengono la conclusione?'
      );
    } finally {
      await page.close();
    }
  });
  test(`sequence lifelines end above the note at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    try {
      await page.goto(`${baseUrl}tests/fixtures/playbackLayout.html?case=sequence`);
      await page.locator('.actor-line').first().waitFor({ state: 'attached' });
      const note = page.locator('.scene-note');
      expect(await note.innerText()).toBe('Le frecce descrivono un modello concettuale.');
      const geometry = await note.evaluate(async element => {
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        const lines = Array.from(document.querySelectorAll<SVGLineElement>('.actor-line'));
        const messages = Array.from(
          document.querySelectorAll<SVGGraphicsElement>('.messageLine0, .messageLine1')
        );
        const messageBottomSvg = Math.max(
          ...messages.map(message => {
            const box = message.getBBox();
            return box.y + box.height;
          })
        );
        const graphic = document.querySelector('.mermaid-diagram > svg');
        if (!graphic) throw new Error('The sequence drawing must exist');
        return {
          background: getComputedStyle(element).backgroundColor,
          noteTop: element.getBoundingClientRect().top,
          svgBottom: graphic.getBoundingClientRect().bottom,
          lineBottoms: lines.map(line => line.getBoundingClientRect().bottom),
          tails: lines.map(line => line.y2.baseVal.value - messageBottomSvg),
          messageBottom: Math.max(
            ...messages.map(message => message.getBoundingClientRect().bottom)
          ),
        };
      });
      expect(geometry.background).toBe('rgb(251, 239, 233)');
      expect(geometry.lineBottoms).toHaveLength(3);
      for (const tail of geometry.tails) expect(tail).toBeCloseTo(20);
      expect(geometry.svgBottom).toBeLessThan(geometry.noteTop);
      for (const bottom of geometry.lineBottoms) {
        expect(bottom).toBeGreaterThan(geometry.messageBottom);
        expect(bottom).toBeLessThan(geometry.svgBottom);
        expect(bottom).toBeLessThan(geometry.noteTop);
      }
    } finally {
      await page.close();
    }
  });
}
test.each([false, true])('reader sequence notes are opaque (dark=%s)', async dark => {
  const page = await browser.newPage();
  try {
    await page.goto(
      `${baseUrl}tests/fixtures/playbackLayout.html?case=sequence&reader=1${dark ? '&dark=1' : ''}`
    );
    const note = page.locator('.scene-note');
    await note.waitFor();
    const background = await note.evaluate(element => {
      const context = document.createElement('canvas').getContext('2d');
      if (!context) throw new Error('A color sampling context is required');
      context.fillStyle = getComputedStyle(element).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    });
    expect(background).toEqual(dark ? [71, 60, 50, 255] : [251, 239, 233, 255]);
  } finally {
    await page.close();
  }
});

test('centers captions within the fitted visual height when the visual changes', async () => {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  try {
    await page.goto(`${baseUrl}tests/fixtures/playbackLayout.html?snapshot&type=parts`);
    await page.locator('.scene-host h2').waitFor();
    await page.evaluate(() => document.fonts.ready);
    const measure = () =>
      page.evaluate(() => {
        const rect = (selector: string) => {
          const element = document.querySelector(selector);
          if (!element) throw new Error('Playback geometry must exist');
          const box = element.getBoundingClientRect();
          return { top: box.top, height: box.height, center: box.top + box.height / 2 };
        };
        return {
          stage: rect('.listening-stage'),
          captions: rect('.captions'),
          visual: rect('.scene-host:not([data-exiting])'),
        };
      });
    await page.waitForFunction(() => !!document.querySelector('.scene-fit')?.getAttribute('style'));
    const before = await measure();
    await page.evaluate(() => dispatchEvent(new Event('playback-short-scene')));
    await page.waitForFunction(height => {
      const current = document
        .querySelector('.scene-host:not([data-exiting])')
        ?.getBoundingClientRect().height;
      return current !== undefined && Math.abs(current - height) > 1;
    }, before.visual.height);
    const after = await measure();
    for (const geometry of [before, after]) {
      expect(geometry.captions.center).toBeCloseTo(geometry.stage.center, 0);
      expect(geometry.visual.center).toBeCloseTo(geometry.stage.center, 0);
    }
    for (const geometry of [before, after])
      expect(geometry.captions.height).toBeLessThanOrEqual(geometry.visual.height + 1);
    expect(after.visual.height).toBeLessThan(before.visual.height);
    await evidence(page, 'centered-stable-columns-1080p');
  } finally {
    await page.close();
  }
});

test.each([
  1024, 1440, 1920,
])('desktop passage retains the title inset and fits its visual card at %spx', async width => {
  const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
  try {
    const measurements = [];
    for (const length of ['', '&long']) {
      await page.goto(`${baseUrl}tests/fixtures/playbackFocus.html?layout${length}`);
      await page.getByRole('button', { name: 'Riproduci', exact: true }).click();
      await page.locator('.scene-host .steps').waitFor();
      await page.waitForFunction(
        () => !!document.querySelector('.scene-fit')?.getAttribute('style')
      );
      measurements.push(
        await page.evaluate(() => {
          const rect = (selector: string) => {
            const element = document.querySelector(selector);
            if (!element) throw new Error(`Missing playback element: ${selector}`);
            return element.getBoundingClientRect().toJSON();
          };
          return {
            title: rect('dialog header h1'),
            label: rect('.captions h2'),
            caption: rect('.captions'),
            visual: rect('.scene-host'),
            slot: rect('.scene-fit'),
          };
        })
      );
    }
    for (const geometry of measurements) {
      expect(geometry.label.left).toBeCloseTo(geometry.title.left, 0);
      expect(geometry.visual.left).toBeGreaterThanOrEqual(geometry.slot.left);
      expect(geometry.visual.right).toBeLessThanOrEqual(geometry.slot.right + 1);
      expect(geometry.visual.top).toBeGreaterThanOrEqual(0);
      expect(geometry.visual.bottom).toBeLessThanOrEqual(900);
    }
    expect(measurements[1].caption.left).toBe(measurements[0].caption.left);
    expect(measurements[1].caption.width).toBe(measurements[0].caption.width);
    for (const geometry of measurements) {
      expect(geometry.caption.height).toBeLessThanOrEqual(geometry.visual.height + 1);
      expect(geometry.caption.top + geometry.caption.height / 2).toBeCloseTo(
        geometry.visual.top + geometry.visual.height / 2,
        0
      );
    }
    await evidence(page, `desktop-caption-${width}`);
  } finally {
    await page.close();
  }
});

test.each([
  'no-preference',
  'reduce',
] as const)('numbered steps join badge centers and terminate at the final row with motion=%s', async reducedMotion => {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion });
    try {
      await page.goto(`${baseUrl}tests/fixtures/playbackLayout.html?case=steps`);
      await page.locator('.steps > li.motion-target').first().waitFor();
      const rows = await page.locator('.steps > li').evaluateAll(elements =>
        elements.map(element => {
          const badge = element.querySelector('.step-index');
          if (!badge) throw new Error('Numbered badge must exist');
          const row = element.getBoundingClientRect();
          const rect = badge.getBoundingClientRect();
          const style = getComputedStyle(element, '::before');
          const scale = rect.width / Number.parseFloat(getComputedStyle(badge).width);
          return {
            badgeCenter: rect.left + rect.width / 2,
            badgeTop: rect.top,
            badgeBottom: rect.bottom,
            lineX: row.left + Number.parseFloat(style.left) * scale,
            lineTop: row.top + Number.parseFloat(style.top) * scale,
            lineBottom: row.bottom - Number.parseFloat(style.bottom) * scale,
            content: style.content,
            stroke: Number.parseFloat(style.borderLeftWidth) * scale,
          };
        })
      );
      expect(rows).toHaveLength(3);
      for (let index = 0; index < rows.length - 1; index++) {
        expect(Math.abs(rows[index].lineX - rows[index].badgeCenter)).toBeLessThanOrEqual(
          rows[index].stroke
        );
        expect(rows[index].lineTop).toBeCloseTo(rows[index].badgeBottom, 0);
        expect(rows[index].lineBottom).toBeCloseTo(rows[index + 1].badgeTop, 0);
      }
      expect(rows.at(-1)?.content).toBe('none');
      await evidence(page, `numbered-motion-${width}-${reducedMotion}`);
    } finally {
      await page.close();
    }
  }
});

test('keeps visual geometry while short captions retain natural height after a passage transition', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await page.goto(`${baseUrl}tests/fixtures/playbackLayout.html?case=steps&clock&transition`);
    await page.locator('.steps > li.motion-target').first().waitFor();
    await page.waitForFunction(() => !!document.querySelector('.scene-fit')?.getAttribute('style'));
    const samples = await page.evaluate(async () => {
      const samples = [];
      for (let frame = 0; frame < 60; frame++) {
        if (frame === 20) dispatchEvent(new Event('playback-next'));
        await new Promise(requestAnimationFrame);
        const bounds = (selector: string) => {
          const element = document.querySelector(selector);
          if (!element) throw new Error(`Missing ${selector} during passage transition`);
          const rect = element.getBoundingClientRect();
          return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
        };
        samples.push({
          label: bounds('.captions h2'),
          caption: bounds('.captions'),
          slot: bounds('.scene-fit'),
          visual: bounds('.scene-host'),
          words: document.querySelectorAll('.caption-word').length,
        });
      }
      return samples;
    });
    expect(samples.at(-1)?.words).toBeLessThan(samples[0].words);
    for (const sample of samples) {
      expect(sample.label.left).toBe(samples[0].label.left);
      expect(sample.caption.left).toBe(samples[0].caption.left);
      expect(sample.caption.width).toBe(samples[0].caption.width);
      expect(sample.caption.height).toBeLessThanOrEqual(sample.visual.height + 1);
      expect(sample.caption.top + sample.caption.height / 2).toBeCloseTo(
        sample.visual.top + sample.visual.height / 2,
        0
      );
      expect(sample.slot).toEqual(samples[0].slot);
      expect(sample.visual).toEqual(samples[0].visual);
    }
    await evidence(page, 'desktop-live-passage-transition');
  } finally {
    await page.close();
  }
});

test.each([
  1440, 390,
])('verdict heading icons keep their spacing in reader and playback at %spx', async width => {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  try {
    for (const reader of [true, false])
      for (const dark of [false, true]) {
        await page.goto(
          `${baseUrl}tests/fixtures/playbackLayout.html?case=comparison${reader ? '&reader' : ''}${dark ? '&dark' : ''}`
        );
        await page.locator('.groups h3 > .meaning-icon').first().waitFor();
        await page.waitForFunction(iconsLoaded);
        if (dark && !reader)
          await page.evaluate(() => document.documentElement.classList.add('dark'));
        const headings = await page
          .locator('.groups h3:has(> .meaning-icon)')
          .evaluateAll(elements =>
            elements.map(element => {
              const icon = element.querySelector<HTMLElement>(':scope > .meaning-icon');
              const label = element.querySelector<HTMLElement>(':scope > span:not(.meaning-icon)');
              if (!icon || !label)
                throw new Error('Verdict heading must retain its icon and label');
              const iconBox = icon.getBoundingClientRect();
              const labelBox = label.getBoundingClientRect();
              const scale = iconBox.width / Number.parseFloat(getComputedStyle(icon).width);
              return {
                gap: (labelBox.left - iconBox.right) / scale,
                label: label.textContent,
                iconWidth: iconBox.width,
              };
            })
          );
        expect(headings.map(heading => heading.label)).toEqual([
          'Richiesta generica',
          'Richiesta efficace',
        ]);
        for (const heading of headings) {
          expect(heading.iconWidth).toBeGreaterThan(0);
          // Reuse the existing assessment/playback heading gap.
          expect(heading.gap).toBeCloseTo(10, 0);
        }
        await evidence(
          page,
          `verdict-heading-${width}-${reader ? 'reader' : 'playback'}-${dark ? 'dark' : 'light'}`
        );
      }
  } finally {
    await page.close();
  }
});
