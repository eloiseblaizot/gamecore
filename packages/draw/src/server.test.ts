import { GameClient } from "@gamecore/client";
import { localTransport } from "@gamecore/client/local";
import { defineGame } from "@gamecore/core";
import { createTestServer, type TestClient } from "@gamecore/server/testing";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Journal } from "./journal.js";
import { LiveJournal, type LiveMessage } from "./live.js";
import { parseJournal, type Op, type StrokeOp } from "./ops.js";
import { drawModule, type DrawModuleOptions } from "./server.js";
import { DrawAuthor, DrawFeed } from "./sync.js";

const game = defineGame({
  id: "dessin",
  name: "Dessin",
  minPlayers: 1,
  maxPlayers: 8,
  settings: { schema: z.strictObject({}), defaults: {} },
  actions: z.strictObject({ type: z.literal("rien") }),
  setup: () => ({}),
  reduce: () => {},
  views: { public: () => ({}) },
});

const dot = (x: number, color: StrokeOp["color"] = "#ff0000"): StrokeOp => ({
  t: "stroke",
  tool: "brush",
  color,
  size: 10,
  opacity: 100,
  pressure: "none",
  p: [x, 10, 255],
});
const live = (n: number, op: StrokeOp): LiveMessage[] => [
  { k: "b", n, op },
  { k: "e", n },
];

/** Chacun dessine sur le document qui porte son identifiant ; tout le monde regarde, sauf Curieux. */
async function setup(options: Partial<DrawModuleOptions> = {}) {
  const draw = drawModule({
    canDraw: (_ctx, sender, doc) => sender.memberId === doc,
    canSee: (_ctx, r) => r.viewer.kind === "player",
    ...options,
  });
  const test = createTestServer({ game, modules: [draw] });
  const alice = test.client();
  const { code, memberId } = await alice.create("player", "Alice");
  const bob = test.client();
  await bob.join(code, "Bob");
  const spectator = test.client();
  await spectator.join(code, "Curieux", { spectator: true });
  const doc = memberId!;
  const send = (c: TestClient, data: unknown) => c.request({ t: "module", name: "draw", data });
  const draws = (c: TestClient) => c.messages("event").filter((e) => e.name === "draw");
  return {
    ...test,
    draw,
    alice,
    bob,
    spectator,
    code,
    doc,
    send,
    draws,
    roomId: test.server.getRoom(code)!.id,
  };
}

describe("drawModule", () => {
  it("relaie les traits à ceux qui ont le droit de voir, jamais à leur auteur, et garde le journal", async () => {
    const { alice, bob, spectator, doc, send, draws, draw, roomId } = await setup();
    expect(await send(alice, { op: "take", doc })).toMatchObject({ n: 0 });
    const m = live(0, dot(1));
    expect(await send(alice, { op: "push", doc, m })).toEqual({ n: 1 });
    expect(draws(bob).map((e) => e.data)).toEqual([{ doc, from: doc, m }]);
    expect(draws(alice)).toEqual([]);
    expect(JSON.stringify(spectator.conn.received)).not.toContain("stroke");
    expect(draw.read(roomId, doc)?.log).toEqual([dot(1)]);
  });

  it("refuse de dessiner chez un autre, ou sans tenir le stylo", async () => {
    const { alice, bob, doc, send, draw, roomId } = await setup();
    const push = { op: "push", doc, m: live(0, dot(1)) };
    await expect(send(bob, { op: "take", doc })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(send(bob, push)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(send(alice, push)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(draw.read(roomId, doc)?.length ?? 0).toBe(0);
  });

  it("refuse les messages mal formés, les trous et les dessins démesurés", async () => {
    const { alice, doc, send } = await setup({ limits: { maxOps: 3, maxPoints: 5 } });
    await send(alice, { op: "take", doc });
    for (const data of [
      {},
      { op: "push", doc, m: [] },
      { op: "take", doc: "../../etc" },
      { op: "take", doc, x: 1 },
    ])
      await expect(send(alice, data)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(send(alice, { op: "push", doc, m: live(4, dot(1)) })).rejects.toMatchObject({
      code: "RULE",
    });
    const long = { ...dot(1), p: Array.from({ length: 18 }, () => 1) };
    await expect(send(alice, { op: "push", doc, m: live(0, long) })).rejects.toMatchObject({ code: "RULE" });
    for (let n = 0; n < 3; n++) await send(alice, { op: "push", doc, m: live(n, dot(n)) });
    await expect(send(alice, { op: "push", doc, m: live(3, dot(3)) })).rejects.toMatchObject({
      code: "RULE",
    });
  });

  it("laisse le jeu refuser une couleur, en direct comme en bloc", async () => {
    const { alice, bob, doc, send, draws, draw, roomId } = await setup({
      accept: (_ctx, _doc, op) => op.t !== "stroke" || op.color === "#000000",
    });
    await send(alice, { op: "take", doc });
    await expect(send(alice, { op: "push", doc, m: live(0, dot(1)) })).rejects.toMatchObject({
      code: "RULE",
    });
    expect(draws(bob)).toEqual([]);
    expect(draw.replace(roomId, doc, [dot(1)])).toBe(false);
    expect(draw.replace(roomId, doc, [dot(1, "#000000")])).toBe(true);
    expect(draw.replace("inconnu", doc, [])).toBe(false);
  });

  it("libère la mémoire à la fermeture du salon et borne le nombre de dessins", async () => {
    const { alice, server, code, doc, send, draw, roomId } = await setup({ canDraw: () => true, maxDocs: 2 });
    await send(alice, { op: "take", doc });
    await send(alice, { op: "take", doc: "b" });
    await expect(send(alice, { op: "take", doc: "c" })).rejects.toMatchObject({ code: "RATE_LIMITED" });
    draw.forget(roomId, "b");
    await send(alice, { op: "take", doc: "c" });
    server.closeRoom(code);
    expect(draw.read(roomId, doc)).toBeNull();
  });
});

describe("PC et iPad du même membre", () => {
  it("le stylo passe à l'iPad : le PC est prévenu, ne dessine plus, mais voit le trait", async () => {
    const draw = drawModule({ canDraw: () => true, canSee: () => true });
    const test = createTestServer({
      game,
      modules: [draw],
      maxDevicesPerMember: 2,
      authenticate: async (c) => ({ provider: "twitch", externalId: c, name: c }),
    });
    const [pc, ipad] = [test.client(), test.client()];
    const { code } = await pc.request<{ code: string }>({
      t: "create",
      as: "player",
      credential: "lea",
      device: "stream",
    });
    await ipad.request({ t: "join", code, profile: { name: "x" }, credential: "lea", device: "planche" });
    const send = (c: TestClient, data: unknown) => c.request({ t: "module", name: "draw", data });
    const events = (c: TestClient, name: string) => c.messages("event").filter((e) => e.name === name);

    await send(pc, { op: "take", doc: "d" });
    // Trait commencé sur le PC, jamais terminé.
    await send(pc, { op: "push", doc: "d", m: [{ k: "b", n: 0, op: dot(1) }] });
    pc.clear();
    ipad.clear();
    expect(await send(ipad, { op: "take", doc: "d" })).toMatchObject({ n: 1 });
    expect(events(pc, "draw:pen")).toHaveLength(1);
    expect(events(ipad, "draw:pen")).toHaveLength(0);
    await expect(send(pc, { op: "push", doc: "d", m: live(1, dot(2)) })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await send(ipad, { op: "push", doc: "d", m: live(1, dot(3)) });
    expect(events(pc, "draw").at(-1)?.data).toMatchObject({ doc: "d", m: live(1, dot(3)) });
    expect(draw.read(test.server.getRoom(code)!.id, "d")?.log).toEqual([dot(1), dot(3)]);
  });
});

describe("DrawAuthor et DrawFeed", () => {
  /** Planche factice : un journal, sans canvas. */
  const fakePad = (ops: Op[] = []) => ({
    journal: new Journal(ops),
    disabled: false,
    load(next: readonly Op[]) {
      this.journal = new Journal(next);
    },
    setDisabled(d: boolean) {
      this.disabled = d;
    },
    finish() {},
  });
  type Pad = ReturnType<typeof fakePad>;

  /** Dessine un point sur la planche et l'annonce, comme le fait `DrawPadEngine`. */
  const paint = (pad: Pad, author: DrawAuthor, x: number) => {
    const n = pad.journal.length;
    pad.journal.append(dot(x));
    for (const m of live(n, dot(x))) author.push(m);
  };

  async function online() {
    const draw = drawModule({ canDraw: () => true, canSee: () => true });
    const { server } = createTestServer({ game, modules: [draw] });
    const make = () => new GameClient({ transport: localTransport(server), storage: null });
    const [a, b] = [make(), make()];
    const { code } = await a.create("player", { profile: { name: "Alice" } });
    await b.join(code, { name: "Bob" });
    const roomId = server.getRoom(code)!.id;
    const loadJournal = async (doc: string) => draw.read(roomId, doc)?.log ?? [];
    const saveJournal = vi.fn(async (doc: string, ops: readonly Op[]) => {
      if (!draw.replace(roomId, doc, parseJournal(ops)!)) throw new Error("refusé");
    });
    const author = (client: typeof a, pad: Pad) => {
      const pen: boolean[] = [];
      const o = {
        client,
        doc: "toile",
        pad,
        loadJournal,
        saveJournal,
        onPen: (mine: boolean) => pen.push(mine),
      };
      return { author: new DrawAuthor(o), pen };
    };
    const xs = (j: { visible: readonly Op[] } | null) => j?.visible.map((o) => (o as StrokeOp).p[0]);
    return {
      draw,
      roomId,
      a,
      b,
      loadJournal,
      saveJournal,
      author,
      xs,
      stored: () => xs(draw.read(roomId, "toile")),
    };
  }

  /** Vue factice : seules les données comptent. */
  function fakeView() {
    let data = new LiveJournal([], true);
    return {
      load: vi.fn((ops: readonly Op[]) => void (data = new LiveJournal(ops, true))),
      push: (m: readonly LiveMessage[]) => m.every((x) => data.apply(x)),
      get journal() {
        return data.journal;
      },
    };
  }

  it("un spectateur arrivé en cours de route voit le même dessin que l'auteur", async () => {
    const t = await online();
    const pad = fakePad();
    const { author } = t.author(t.a, pad);
    await author.take();
    paint(pad, author, 1);
    await vi.waitFor(() => expect(t.stored()).toEqual([1]));
    const view = fakeView();
    const feed = new DrawFeed(t.b, t.loadJournal);
    feed.watch("toile", view);
    paint(pad, author, 2);
    paint(pad, author, 3);
    await vi.waitFor(() => expect(t.xs(view.journal)).toEqual([1, 2, 3]));
    feed.close();
    author.close();
  });

  it("envoie au serveur ce qui a été dessiné hors ligne", async () => {
    const t = await online();
    const pad = fakePad([dot(1), dot(2)]);
    const { author } = t.author(t.a, pad);
    await author.take();
    expect(t.stored()).toEqual([1, 2]);
    expect(t.saveJournal).toHaveBeenCalledTimes(1);
    paint(pad, author, 3);
    await vi.waitFor(() => expect(t.stored()).toEqual([1, 2, 3]));
    author.close();
  });

  it("passe le dessin d'un appareil à l'autre, dans les deux sens, sans rien perdre", async () => {
    const t = await online();
    const [pc, ipad] = [fakePad(), fakePad()];
    const onPc = t.author(t.a, pc);
    const onIpad = t.author(t.b, ipad);
    await onPc.author.take();
    paint(pc, onPc.author, 1);
    onPc.author.flush();
    await vi.waitFor(() => expect(t.stored()).toEqual([1]));

    await onIpad.author.take();
    expect(t.xs(ipad.journal)).toEqual([1]);
    paint(ipad, onIpad.author, 2);
    await vi.waitFor(() => expect(t.stored()).toEqual([1, 2]));
    await onPc.author.take();
    expect(t.xs(pc.journal)).toEqual([1, 2]);
    paint(pc, onPc.author, 3);
    await vi.waitFor(() => expect(t.stored()).toEqual([1, 2, 3]));
    onPc.author.close();
    onIpad.author.close();
  });
});
