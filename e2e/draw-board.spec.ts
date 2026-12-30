/**
 * @gamecore/draw dans un vrai navigateur : pixels, pression, gestes tactiles, rejet de la paume,
 * vue en direct et reprise après rechargement (exemple `examples/draw-board`).
 */

import { expect, test, type CDPSession, type Page } from "@playwright/test";
import type { DrawPadEngine } from "../packages/draw/src/client.js";

test.use({ baseURL: "http://localhost:4176", viewport: { width: 1200, height: 800 } });

declare global {
  interface Window {
    pad: DrawPadEngine;
  }
}

type Rgba = [number, number, number, number];

/** Couleur d'un pixel du document, sur la planche (0) ou la vue en direct (1). */
const pixel = (page: Page, x: number, y: number, which = 0) =>
  page.evaluate(
    ([x, y, which]) => {
      const host = document.querySelectorAll('[role="img"]')[which]!;
      const canvas = host.querySelector("canvas")!;
      return [...canvas.getContext("2d")!.getImageData(x, y, 1, 1).data] as Rgba;
    },
    [x, y, which] as const,
  );

/** Point du document → point de la page. */
const toPage = (page: Page, x: number, y: number) =>
  page.evaluate(
    ([x, y]) => {
      const r = document.querySelector('[role="img"] canvas')!.getBoundingClientRect();
      return { x: r.left + (x / 1600) * r.width, y: r.top + (y / 1200) * r.height };
    },
    [x, y] as const,
  );

const strokes = (page: Page) => page.evaluate(() => window.pad.journal.visible.length);

async function open(page: Page): Promise<CDPSession> {
  await page.goto("/");
  await expect(page.locator('[role="img"] canvas')).toHaveCount(4);
  await page.waitForFunction(() => Boolean(window.pad));
  return page.context().newCDPSession(page);
}

async function drag(page: Page, points: [number, number][]) {
  const [first, ...rest] = await Promise.all(points.map(([x, y]) => toPage(page, x, y)));
  await page.mouse.move(first!.x, first!.y);
  await page.mouse.down();
  for (const p of rest) await page.mouse.move(p.x, p.y, { steps: 12 });
  await page.mouse.up();
}

/** Gestes tactiles : chaque étape donne la position (page) de tous les doigts posés. */
async function touch(cdp: CDPSession, steps: { x: number; y: number }[][]) {
  let fingers = 0;
  for (const step of steps) {
    const touchPoints = step.map((p, id) => ({ ...p, id }));
    const type = step.length > fingers ? "touchStart" : step.length < fingers ? "touchEnd" : "touchMove";
    await cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
    fingers = step.length;
  }
}

const pen = (
  cdp: CDPSession,
  type: "mousePressed" | "mouseMoved" | "mouseReleased",
  p: { x: number; y: number },
  force: number,
) =>
  cdp.send("Input.dispatchMouseEvent", {
    type,
    ...p,
    force,
    pointerType: "pen",
    button: "left",
    buttons: type === "mouseReleased" ? 0 : 1,
    clickCount: 1,
  });

test("souris : le trait s'affiche, se voit en direct, s'annule et se rétablit au clavier", async ({
  page,
}) => {
  await open(page);
  await page.getByRole("button", { name: "Rouge" }).click();
  await drag(page, [
    [300, 600],
    [1300, 600],
  ]);
  expect(await pixel(page, 800, 600)).toEqual([229, 52, 43, 255]);
  await expect.poll(() => pixel(page, 800, 600, 1)).toEqual([229, 52, 43, 255]);
  await page.keyboard.press("ControlOrMeta+z");
  expect((await pixel(page, 800, 600))[3]).toBe(0);
  await expect.poll(async () => (await pixel(page, 800, 600, 1))[3]).toBe(0);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => pixel(page, 800, 600, 1)).toEqual([229, 52, 43, 255]);
});

test("un trait transparent ne fonce pas là où il se recouvre, et la gomme rend le papier", async ({
  page,
}) => {
  await open(page);
  await page.evaluate(() => window.pad.setTools({ color: "#000000", opacity: 50, size: 60, smoothing: 0 }));
  await drag(page, [
    [300, 600],
    [1300, 600],
    [800, 300],
    [800, 900],
  ]);
  const once = (await pixel(page, 400, 600))[3];
  const twice = (await pixel(page, 800, 600))[3];
  expect(once).toBeGreaterThan(120);
  expect(once).toBeLessThan(135);
  expect(twice).toBe(once);
  await page.evaluate(() => window.pad.setTools({ tool: "eraser", eraserSize: 100 }));
  await drag(page, [
    [400, 500],
    [400, 700],
  ]);
  expect((await pixel(page, 400, 600))[3]).toBe(0);
});

test("le direct, l'annulation et le rendu complet donnent la même image", async ({ page }) => {
  await open(page);
  const cdp = await page.context().newCDPSession(page);
  await page.evaluate(() => window.pad.setTools({ size: 40, pressure: "both" }));
  const path = await Promise.all(
    Array.from({ length: 40 }, (_, i) => toPage(page, 300 + i * 25, 600 + 250 * Math.sin(i / 4))),
  );
  await pen(cdp, "mousePressed", path[0]!, 0.1);
  for (const [i, p] of path.entries()) await pen(cdp, "mouseMoved", p, 0.1 + (i / 40) * 0.8);
  await pen(cdp, "mouseReleased", path.at(-1)!, 0);
  await drag(page, [
    [300, 200],
    [1200, 1000],
  ]);
  const read = (which: number) =>
    page.evaluate((which) => {
      const c = document.querySelectorAll('[role="img"]')[which]!.querySelector("canvas")!;
      const { data } = c.getContext("2d")!.getImageData(0, 0, c.width, c.height);
      let sum = 0;
      for (let i = 3; i < data.length; i += 4) sum += data[i]!;
      return sum;
    }, which);
  const live = await read(0);
  expect(live).toBeGreaterThan(0);
  await expect.poll(() => read(1)).toBe(live);
  // Annuler puis rétablir reconstruit tout depuis le journal. L'anticrénelage peut s'arrondir
  // autrement (le trait en direct passe par un calque), mais aucun pixel ne doit changer à l'œil.
  const worst = await page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('[role="img"] canvas')!;
    const grab = () => canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
    const before = grab();
    for (let i = 0; i < 2; i++) window.pad.undo();
    const empty = grab().every((v) => v === 0);
    for (let i = 0; i < 2; i++) window.pad.redo();
    const after = grab();
    let max = 0;
    for (let i = 3; i < after.length; i += 4) max = Math.max(max, Math.abs(after[i]! - before[i]!));
    return { empty, max };
  });
  expect(worst.empty).toBe(true);
  expect(worst.max).toBeLessThanOrEqual(2);
});

test("la pression du stylet change l'épaisseur, pas celle de la souris", async ({ page }) => {
  const cdp = await open(page);
  await page.evaluate(() => window.pad.setTools({ size: 80, pressure: "size", smoothing: 0 }));
  const thickness = async (y: number) => {
    let n = 0;
    for (let d = -60; d <= 60; d += 4) if ((await pixel(page, 800, y + d))[3] > 128) n += 4;
    return n;
  };
  for (const [y, force] of [
    [300, 0.1],
    [600, 0.9],
  ] as const) {
    const [a, b] = [await toPage(page, 400, y), await toPage(page, 1200, y)];
    await pen(cdp, "mousePressed", a, force);
    for (let i = 1; i <= 10; i++)
      await pen(cdp, "mouseMoved", { x: a.x + ((b.x - a.x) * i) / 10, y: a.y }, force);
    await pen(cdp, "mouseReleased", b, 0);
  }
  await drag(page, [
    [400, 900],
    [1200, 900],
  ]);
  const [light, strong, mouse] = [await thickness(300), await thickness(600), await thickness(900)];
  expect(light).toBeLessThan(30);
  expect(strong).toBeGreaterThan(60);
  expect(mouse).toBeGreaterThanOrEqual(76);
});

test("doigt : dessine, pince sans laisser de trait, annule à deux doigts et rétablit à trois", async ({
  page,
}) => {
  const cdp = await open(page);
  const c = await toPage(page, 800, 600);
  const at = (dx: number, dy = 0) => ({ x: c.x + dx, y: c.y + dy });
  await touch(cdp, [[at(-100)], [at(-60)], [at(0)], [at(60)], []]);
  expect(await strokes(page)).toBe(1);

  await touch(cdp, [[at(-50)], [at(-50), at(50)], [at(-90), at(90)], [at(-150), at(150)], []]);
  expect(await strokes(page)).toBe(1);
  expect(await page.evaluate(() => window.pad.zoom)).toBeCloseTo(3, 0);

  await touch(cdp, [[at(-30)], [at(-30), at(30)], []]);
  expect(await strokes(page)).toBe(0);
  await touch(cdp, [[at(-30)], [at(-30), at(30)], [at(-30), at(30), at(0, 40)], []]);
  expect(await strokes(page)).toBe(1);
});

test("dès qu'un stylet est vu, la paume et les doigts ne dessinent plus", async ({ page }) => {
  const cdp = await open(page);
  const c = await toPage(page, 800, 600);
  await pen(cdp, "mousePressed", c, 0.5);
  await pen(cdp, "mouseMoved", { x: c.x + 40, y: c.y }, 0.5);
  // La paume se pose pendant le trait.
  await touch(cdp, [[{ x: c.x + 100, y: c.y + 80 }], [{ x: c.x + 130, y: c.y + 90 }], []]);
  await pen(cdp, "mouseMoved", { x: c.x + 80, y: c.y }, 0.5);
  await pen(cdp, "mouseReleased", { x: c.x + 80, y: c.y }, 0);
  expect(await strokes(page)).toBe(1);
  await touch(cdp, [[{ x: c.x - 100, y: c.y }], [{ x: c.x, y: c.y + 60 }], []]);
  expect(await strokes(page)).toBe(1);
});

test("un dessin survit au rechargement de la page", async ({ page }) => {
  await open(page);
  await drag(page, [
    [300, 600],
    [1300, 600],
  ]);
  await drag(page, [
    [300, 800],
    [1300, 800],
  ]);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise<number>((resolve) => {
            const r = indexedDB.open("draw-board");
            r.onsuccess = () => {
              const count = r.result.transaction("ops").objectStore("ops").count();
              count.onsuccess = () => resolve(count.result);
            };
          }),
      ),
    )
    .toBe(2);
  await page.reload();
  await page.waitForFunction(() => Boolean(window.pad));
  expect(await strokes(page)).toBe(2);
  // Repris hors ligne, le dessin est renvoyé au serveur, puis à ceux qui regardent.
  await expect.poll(async () => (await pixel(page, 800, 600, 1))[3]).toBe(255);
});

test("le trait reste immédiat sur un dessin chargé", async ({ page }) => {
  await open(page);
  const worst = await page.evaluate(async () => {
    const stroke = (y: number) => ({
      t: "stroke" as const,
      tool: "brush" as const,
      color: "#1b1b22",
      size: 12,
      opacity: 100,
      pressure: "none" as const,
      p: Array.from({ length: 200 }, (_, i) => [i * 8, y, 255]).flat(),
    });
    window.pad.load(Array.from({ length: 1500 }, (_, i) => stroke(i % 1200)));
    await new Promise((r) => setTimeout(r, 100));
    const host = document.querySelector<HTMLElement>('[role="img"]')!;
    const r = host.getBoundingClientRect();
    const fire = (type: string, x: number) =>
      host.dispatchEvent(
        new PointerEvent(type, {
          pointerId: 1,
          pointerType: "mouse",
          button: 0,
          buttons: 1,
          clientX: r.left + x,
          clientY: r.top + 200,
          bubbles: true,
        }),
      );
    fire("pointerdown", 100);
    const times: number[] = [];
    for (let i = 0; i < 200; i++) {
      const t = performance.now();
      fire("pointermove", 100 + i * 2);
      times.push(performance.now() - t);
    }
    fire("pointerup", 500);
    return times.sort((a, b) => a - b)[Math.floor(times.length * 0.99)]!;
  });
  expect(worst).toBeLessThan(16);
});
