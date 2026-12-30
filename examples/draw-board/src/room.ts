/** Un salon dans la page : l'autrice dessine, un second joueur regarde. */

import { GameClient, memoryStore } from "@gamecore/client";
import { localTransport } from "@gamecore/client/local";
import { defineGame } from "@gamecore/core";
import type { Op } from "@gamecore/draw";
import { DrawFeed } from "@gamecore/draw/client";
import { drawModule } from "@gamecore/draw/server";
import { GameServer, silentLogger } from "@gamecore/server";
import { z } from "zod";

const game = defineGame({
  id: "planche",
  name: "Planche",
  minPlayers: 1,
  maxPlayers: 2,
  settings: { schema: z.strictObject({}), defaults: {} },
  actions: z.strictObject({ type: z.literal("rien") }),
  setup: () => ({}),
  reduce: () => {},
  views: { public: () => ({}) },
});

export const DOC = "toile";

export async function openRoom() {
  const draw = drawModule({
    canDraw: (ctx, sender) => sender.memberId === ctx.hostId,
    canSee: () => true,
  });
  const server = new GameServer({ game, modules: [draw], logger: silentLogger });
  const connect = () =>
    new GameClient({ transport: localTransport(server, { latencyMs: 20 }), storage: memoryStore() });
  const author = connect();
  const { code } = await author.create("player", { profile: { name: "Autrice" } });
  const watcher = connect();
  await watcher.join(code, { name: "Public" });
  const roomId = server.getRoom(code)!.id;
  // Avec un vrai serveur, ces deux fonctions sont des appels HTTP.
  const loadJournal = (doc: string) => Promise.resolve(draw.read(roomId, doc)?.log ?? []);
  const saveJournal = (doc: string, ops: readonly Op[]) =>
    draw.replace(roomId, doc, ops) ? Promise.resolve() : Promise.reject(new Error("Dessin refusé."));
  return { author, loadJournal, saveJournal, feed: new DrawFeed(watcher, loadJournal) };
}
