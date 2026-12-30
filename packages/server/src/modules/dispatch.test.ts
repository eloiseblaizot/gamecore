import { defineGame } from "@gamecore/core";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createTestServer } from "../testing.js";
import type { DispatchResult, ModuleContext, ServerModule } from "./module.js";

interface VoteState {
  round: number;
  total: number;
  actors: string[];
}

const base = {
  id: "vote",
  name: "Vote",
  minPlayers: 1,
  maxPlayers: 4,
  settings: { schema: z.strictObject({ open: z.boolean() }), defaults: { open: true } },
  actions: z.strictObject({ type: z.literal("next") }),
  setup: (): VoteState => ({ round: 1, total: 0, actors: [] }),
};

/** Jeu dont le total des votes est compté par un module, hors de l'état. */
const vote = defineGame({
  ...base,
  systemActions: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("tally"), round: z.number().int(), votes: z.number().int().min(0) }),
    z.strictObject({ type: z.literal("crash") }),
  ]),
  reduce(s: VoteState, action, ctx) {
    s.actors.push(ctx.actor.kind);
    if (action.type === "crash") throw new Error("secret interne");
    if (action.type === "next") s.round++;
    else {
      if (action.round !== s.round) ctx.reject("Trop tard.");
      s.total = action.votes;
    }
  },
  views: { public: (s: VoteState) => s },
});

/** Module qui expose son contexte au test, comme le ferait un bot de chat qui le conserve. */
function spyModule() {
  let ctx!: ModuleContext;
  const module: ServerModule = {
    name: "spy",
    handles: ["module"],
    onAttach: (c) => void (ctx ??= c),
    handle: (c, _sender, message) =>
      message.t === "module" ? { ok: c.dispatch(message.data).ok } : undefined,
  };
  return { module, ctx: () => ctx };
}

async function start(game: Parameters<typeof createTestServer>[0]["game"] = vote) {
  const spy = spyModule();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const test = createTestServer({ game, modules: [spy.module], logger });
  const player = test.client<VoteState>();
  const { code } = await player.create("player", "Alice");
  return { ...test, player, code, spy, logger };
}

const code = (r: DispatchResult) => (r.ok ? "ok" : r.error.code);

describe("ModuleContext.dispatch", () => {
  it("applique une action système déclarée et la diffuse à tout le monde", async () => {
    const { player, spy } = await start();
    await player.lobby({ op: "start" });
    player.clear();
    expect(spy.ctx().dispatch({ type: "tally", round: 1, votes: 42 })).toEqual({ ok: true });
    expect(player.sync().game?.public).toEqual({ round: 1, total: 42, actors: ["system"] });
    expect(player.messages("sync")).toHaveLength(1);
  });

  it("refuse une action hors schéma, y compris une action réservée aux clients", async () => {
    const { player, spy, logger } = await start();
    await player.lobby({ op: "start" });
    player.clear();
    for (const bad of [{ type: "next" }, { type: "tally", round: 1, votes: -1 }, null, "tally"]) {
      expect(code(spy.ctx().dispatch(bad))).toBe("BAD_REQUEST");
    }
    expect(player.messages("sync")).toEqual([]);
    expect(logger.error).toHaveBeenCalledTimes(4);
  });

  it("refuse tout quand le jeu ne déclare aucune action système", async () => {
    const silent = defineGame({
      ...base,
      reduce: (s: VoteState) => void s.round++,
      views: { public: (s: VoteState) => s },
    });
    const { player, spy } = await start(silent);
    await player.lobby({ op: "start" });
    expect(code(spy.ctx().dispatch({ type: "tally", round: 1, votes: 1 }))).toBe("BAD_REQUEST");
    expect(player.sync().game?.public.round).toBe(1);
  });

  it("rend le refus des règles sans modifier l'état", async () => {
    const { player, spy, logger } = await start();
    await player.lobby({ op: "start" });
    await player.act({ type: "next" });
    const before = player.sync().version;
    expect(code(spy.ctx().dispatch({ type: "tally", round: 1, votes: 9 }))).toBe("RULE");
    expect(player.sync().version).toBe(before);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("n'agit pas hors partie ni après la fermeture du salon", async () => {
    const { player, spy, server, code: room } = await start();
    expect(code(spy.ctx().dispatch({ type: "tally", round: 1, votes: 1 }))).toBe("NOT_PLAYING");
    await player.lobby({ op: "start" });
    server.closeRoom(room);
    expect(code(spy.ctx().dispatch({ type: "tally", round: 1, votes: 1 }))).toBe("NOT_PLAYING");
  });

  it("ne lève pas d'exception quand le jeu plante, et masque le détail", async () => {
    const { player, spy, logger } = await start();
    await player.lobby({ op: "start" });
    const res = spy.ctx().dispatch({ type: "crash" });
    expect(code(res)).toBe("INTERNAL");
    expect(JSON.stringify(res)).not.toContain("secret interne");
    expect(logger.error).toHaveBeenCalledWith("erreur dans le code du jeu", expect.anything());
  });

  it("fonctionne depuis le traitement d'un message", async () => {
    const { player } = await start();
    await player.lobby({ op: "start" });
    const data = { type: "tally", round: 1, votes: 3 };
    expect(await player.request({ t: "module", name: "spy", data })).toEqual({ ok: true });
    expect(player.sync().game?.public.total).toBe(3);
  });

  it("un contexte conservé lit toujours l'état actuel du salon", async () => {
    const { player, spy } = await start();
    expect([spy.ctx().status, spy.ctx().settings]).toEqual(["lobby", { open: true }]);
    await player.lobby({ op: "settings", settings: { open: false } });
    await player.lobby({ op: "start" });
    expect([spy.ctx().status, spy.ctx().settings]).toEqual(["playing", { open: false }]);
    expect(spy.ctx().hostId).toBe(player.sync().you.id);
  });
});
