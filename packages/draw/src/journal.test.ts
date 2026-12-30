import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { isGray, paletteResolver, toGray, UNKNOWN_COLOR } from "./color.js";
import { Journal } from "./journal.js";
import { LiveJournal, LiveSender, MAX_BATCH_POINTS, liveMessageSchema, type LiveMessage } from "./live.js";
import { DOC_4_3, UNDO_LIMIT, parseJournal, type Op, type StrokeOp } from "./ops.js";
import { fitView, toDoc, transformView } from "./view.js";

const stroke = (points = 1, extra: Partial<StrokeOp> = {}): StrokeOp => ({
  t: "stroke",
  tool: "brush",
  color: "#ff0000",
  size: 10,
  opacity: 100,
  pressure: "none",
  p: Array.from({ length: points }, (_, i) => [i % 1600, i % 1200, 255]).flat(),
  ...extra,
});
const undo: Op = { t: "undo" };
const redo: Op = { t: "redo" };

describe("Journal", () => {
  it("annule, rétablit, et oublie le futur après un nouveau trait", () => {
    const [a, b, c] = [stroke(1), stroke(2), stroke(3)];
    const j = new Journal([a, b]);
    expect(j.append(undo)).toEqual({ kind: "rebuild" });
    expect(j.visible).toEqual([a]);
    expect(j.append(redo)).toEqual({ kind: "paint", op: b });
    j.append(undo);
    j.append(c);
    expect(j.visible).toEqual([a, c]);
    expect(j.canRedo).toBe(false);
    expect(j.append(redo)).toEqual({ kind: "none" });
    expect(j.length).toBe(7);
  });

  it("n'annule pas plus de 100 opérations, même par étapes", () => {
    const j = new Journal(Array.from({ length: UNDO_LIMIT + 20 }, () => stroke()));
    for (let i = 0; i < 300; i++) j.append(undo);
    expect(j.visible).toHaveLength(20);
    j.append(stroke());
    j.append(undo);
    j.append(undo);
    expect(j.visible).toHaveLength(20);
  });

  it("sait si la toile est vide", () => {
    expect(new Journal().isEmpty).toBe(true);
    expect(new Journal([stroke()]).isEmpty).toBe(false);
    expect(new Journal([stroke(), undo]).isEmpty).toBe(true);
    expect(new Journal([stroke(), { t: "clear" }]).isEmpty).toBe(true);
    expect(new Journal([stroke(), { t: "clear" }, undo]).isEmpty).toBe(false);
    expect(new Journal([stroke(1, { tool: "eraser" })]).isEmpty).toBe(true);
  });

  it("deux copies du même journal donnent la même image", () => {
    const ops = [stroke(1), stroke(2), undo, stroke(3), undo, undo, redo];
    expect(new Journal(new Journal(ops).log).visible).toEqual(new Journal(ops).visible);
  });
});

describe("validation", () => {
  it("accepte un journal valide et refuse tout le reste", () => {
    expect(parseJournal([stroke(3), undo, { t: "clear" }])).toHaveLength(3);
    const bad: unknown[] = [
      null,
      {},
      [null],
      [{ t: "svg", data: "<script>" }],
      [{ ...stroke(), color: "url(javascript:1)" }],
      [{ ...stroke(), color: 256 }],
      [{ ...stroke(), size: 5000 }],
      [{ ...stroke(), p: [1, 2] }],
      [{ ...stroke(), p: [] }],
      [{ ...stroke(), p: [1, 2, 300] }],
      [{ ...stroke(), p: [1e9, 2, 255] }],
      [{ ...stroke(), p: [0.5, 2, 255] }],
      [{ ...stroke(), p: [null, 2, 255] }],
      [{ ...stroke(), extra: 1 }],
    ];
    for (const raw of bad) expect(parseJournal(raw), JSON.stringify(raw)).toBeNull();
  });

  it("borne le nombre d'opérations et de points", () => {
    expect(parseJournal([undo, undo, undo], { maxOps: 2, maxPoints: 100 })).toBeNull();
    expect(parseJournal([stroke(60), stroke(60)], { maxOps: 10, maxPoints: 100 })).toBeNull();
  });
});

describe("couleurs", () => {
  it("résout les pastilles sans jamais inventer une couleur inconnue", () => {
    const resolve = paletteResolver(["#111111", "#222222"]);
    expect([resolve(1), resolve(9), resolve("#abcdef")]).toEqual(["#222222", UNKNOWN_COLOR, "#abcdef"]);
  });

  it("convertit en gris selon la luminosité perçue", () => {
    expect(toGray("#ffffff")).toBe("#ffffff");
    expect(toGray("#000000")).toBe("#000000");
    const [green, blue] = [toGray("#00ff00"), toGray("#0000ff")];
    expect(isGray(green) && isGray(blue)).toBe(true);
    expect(green > blue).toBe(true);
    expect(isGray("#808081")).toBe(false);
  });
});

describe("placement de la toile", () => {
  const view = fitView(DOC_4_3, 800, 800);

  it("ajuste et centre la toile", () => {
    expect(view).toEqual({ x: 0, y: 100, scale: 0.5, angle: 0 });
    expect(toDoc(view, { x: 400, y: 400 })).toEqual({ x: 800, y: 600 });
  });

  it("garde sous les doigts le point pincé, même en tournant", () => {
    const at = { x: 200, y: 300 };
    const before = toDoc(view, at);
    const moved = { x: 260, y: 310 };
    const after = toDoc(transformView(view, at, moved, 2.5, 1.1), moved);
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
  });
});

describe("direct", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Messages qu'émettrait la planche pour un trait de `points` points. */
  function* live(n: number, points: number, chunk = 7): Generator<LiveMessage> {
    const op = stroke(points);
    yield { k: "b", n, op: { ...op, p: op.p.slice(0, 3) } };
    for (let i = 3; i < op.p.length; i += chunk * 3) yield { k: "p", n, p: op.p.slice(i, i + chunk * 3) };
    yield { k: "e", n };
  }

  it("reconstitue exactement le dessin, par lots valides et à 12 envois par seconde au plus", async () => {
    const remote = new LiveJournal();
    const times: number[] = [];
    const sender = new LiveSender({
      send: async (batch) => {
        times.push(Date.now());
        expect(JSON.stringify(batch).length).toBeLessThan(15_000);
        for (const m of batch) {
          expect(liveMessageSchema.safeParse(m).success).toBe(true);
          expect(remote.apply(m)).toBe(true);
        }
      },
      onDesync: () => expect.unreachable(),
    });
    for (const [n, points] of [5000, 1, 40].entries()) for (const m of live(n, points)) sender.push(m);
    sender.push({ k: "o", n: 3, op: undo });
    await vi.advanceTimersByTimeAsync(2000);
    expect(remote.journal.log).toEqual([stroke(5000), stroke(1), stroke(40), undo]);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(83);
    expect(times.length).toBeGreaterThan(5000 / MAX_BATCH_POINTS);
  });

  it("s'arrête au premier refus et reprend après resynchronisation", async () => {
    const onDesync = vi.fn();
    const send = vi.fn().mockRejectedValueOnce(new Error("coupure")).mockResolvedValue(undefined);
    const sender = new LiveSender({ send, onDesync });
    sender.push({ k: "o", n: 0, op: undo });
    await vi.advanceTimersByTimeAsync(200);
    sender.push({ k: "o", n: 1, op: undo });
    await vi.advanceTimersByTimeAsync(200);
    expect(onDesync).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    sender.resume();
    sender.push({ k: "o", n: 2, op: undo });
    await vi.advanceTimersByTimeAsync(200);
    expect(send).toHaveBeenLastCalledWith([{ k: "o", n: 2, op: undo }]);
  });

  it("détecte un trou, ignore ce qui est déjà connu", () => {
    const j = new LiveJournal([stroke()]);
    expect(j.apply({ k: "o", n: 0, op: undo })).toBe(true);
    expect(j.journal.length).toBe(1);
    expect(j.apply({ k: "o", n: 2, op: undo })).toBe(false);
    expect(j.apply({ k: "p", n: 1, p: [1, 2, 3] })).toBe(false);
  });

  it("arrivé au milieu d'un trait, attend sa fin pour redemander le dessin", () => {
    const j = new LiveJournal([], true);
    expect(j.apply({ k: "p", n: 0, p: [1, 2, 3] })).toBe(true);
    expect(j.apply({ k: "e", n: 0 })).toBe(false);
  });
});
