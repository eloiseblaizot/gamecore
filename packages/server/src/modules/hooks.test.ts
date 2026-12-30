import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rps, type RpsState } from "../__fixtures__/rps.js";
import { createTestServer } from "../testing.js";
import type { ModuleContext, ServerModule } from "./module.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const seen = (ctx: ModuleContext) => `${ctx.status}:${(ctx.gameState() as RpsState | null)?.phase ?? "-"}`;

async function setup(...modules: ServerModule[]) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const test = createTestServer({ game: rps, modules, logger });
  const alice = test.client();
  const { code } = await alice.create("player", "Alice");
  const bob = test.client();
  await bob.join(code, "Bob");
  return { ...test, alice, bob, code, logger };
}

describe("onGameUpdate", () => {
  it("suit la partie : lancement, action, minuteur, fin, retour au salon", async () => {
    const log: string[] = [];
    const { alice } = await setup({ name: "spy", onGameUpdate: (ctx) => void log.push(seen(ctx)) });
    expect(log).toEqual([]);
    await alice.lobby({ op: "settings", settings: { rounds: 1 } });
    await alice.lobby({ op: "start" });
    await alice.act({ type: "choose", choice: "rock" });
    await vi.advanceTimersByTimeAsync(10_000);
    await alice.act({ type: "next" });
    await alice.lobby({ op: "end" });
    expect(log).toEqual([
      "lobby:-",
      "playing:choosing",
      "playing:choosing",
      "playing:reveal",
      "finished:over",
      "lobby:-",
    ]);
  });

  it("ne se déclenche ni pour une arrivée, ni pour une action refusée", async () => {
    const onGameUpdate = vi.fn();
    const { alice, client, code } = await setup({ name: "spy", onGameUpdate });
    await alice.lobby({ op: "start" });
    onGameUpdate.mockClear();
    await client().join(code, "Curieux");
    await expect(alice.act({ type: "next" })).rejects.toMatchObject({ code: "RULE" });
    expect(onGameUpdate).not.toHaveBeenCalled();
  });

  it("arrive après la diffusion, et un dispatch y est diffusé à son tour", async () => {
    const order: string[] = [];
    const { alice } = await setup({
      name: "spy",
      onGameUpdate(ctx) {
        order.push(`module:${seen(ctx)}`);
        const s = ctx.gameState() as RpsState | null;
        if (s?.phase === "choosing") expect(ctx.dispatch({ type: "timeout" })).toEqual({ ok: true });
      },
    });
    const send = alice.conn.send.bind(alice.conn);
    alice.conn.send = (data) => {
      const m = JSON.parse(data) as { t: string; game?: { public: { phase: string } } | null };
      if (m.t === "sync" && m.game) order.push(`client:${m.game.public.phase}`);
      send(data);
    };
    await alice.lobby({ op: "start" });
    expect(order).toEqual([
      "client:choosing",
      "module:playing:choosing",
      "client:reveal",
      "module:playing:reveal",
    ]);
  });

  it("interrompt une boucle sans fin entre un module et le jeu", async () => {
    const onGameUpdate = vi.fn((ctx: ModuleContext) => void ctx.dispatch({ type: "timeout" }));
    const { alice, logger } = await setup({ name: "boucle", onGameUpdate });
    await alice.lobby({ op: "start" });
    expect(onGameUpdate).toHaveBeenCalledTimes(20);
    expect(logger.error).toHaveBeenCalledWith(
      "boucle entre un module et le jeu interrompue",
      expect.anything(),
    );
    // Le salon fonctionne toujours.
    await alice.act({ type: "next" });
    expect(alice.sync().game?.public).toMatchObject({ round: 2 });
  });

  it("une erreur, même asynchrone, n'affecte ni le salon ni les autres modules", async () => {
    const after = vi.fn();
    const { alice, logger } = await setup(
      {
        name: "sync",
        onGameUpdate() {
          throw new Error("panne");
        },
      },
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      { name: "async", onGameUpdate: () => Promise.reject(new Error("panne")) },
      { name: "sain", onGameUpdate: after },
    );
    await alice.lobby({ op: "start" });
    await vi.advanceTimersByTimeAsync(0);
    expect(alice.sync().room.status).toBe("playing");
    expect(after).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls.map(([, d]) => (d as { module: string }).module)).toEqual([
      "sync",
      "async",
    ]);
  });
});

describe("onRoomClose", () => {
  it("prévient les modules une seule fois, avant le départ des connexions", async () => {
    const results: string[] = [];
    const { alice, server, code } = await setup({
      name: "spy",
      onRoomClose(ctx) {
        ctx.send(() => true, { t: "event", name: "fin" });
        const res = ctx.dispatch({ type: "timeout" });
        results.push(res.ok ? "ok" : res.error.code);
      },
    });
    await alice.lobby({ op: "start" });
    alice.clear();
    server.closeRoom(code);
    server.close();
    expect(results).toEqual(["NOT_PLAYING"]);
    expect(alice.conn.received).toEqual([
      { t: "event", name: "fin" },
      { t: "bye", reason: "closed" },
    ]);
  });

  it("se déclenche aussi pour un salon vide depuis trop longtemps", async () => {
    const onRoomClose = vi.fn();
    const { alice, bob } = await setup({ name: "spy", onRoomClose });
    alice.disconnect();
    bob.disconnect();
    // Les places se libèrent après 2 min, ce qui relance le délai de fermeture (10 min).
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(onRoomClose).toHaveBeenCalledTimes(1);
  });
});
