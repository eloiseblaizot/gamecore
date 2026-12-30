import { describe, expect, it } from "vitest";
import { rps } from "../__fixtures__/rps.js";
import { createTestServer } from "../testing.js";
import type { ModuleContext } from "./module.js";

describe("ModuleContext.identity", () => {
  it("relie un membre à son compte, côté serveur seulement", async () => {
    let ctx!: ModuleContext;
    const { client } = createTestServer({
      game: rps,
      modules: [{ name: "spy", onAttach: (c) => void (ctx = c) }],
      authenticate: async () => ({ provider: "twitch", externalId: "987654321", name: "Zoé" }),
    });
    const alice = client();
    const { code, memberId } = await alice.create("player", "Alice");
    const zoe = client();
    const joined = await zoe.request<{ memberId: string }>({
      t: "join",
      code,
      profile: { name: "Zoé" },
      credential: "ticket",
    });
    await alice.lobby({ op: "addBot" });
    const bot = alice.sync().room.members.find((m) => m.provider === "bot")!;

    expect(ctx.identity(joined.memberId)).toEqual({ provider: "twitch", externalId: "987654321" });
    expect(ctx.identity(memberId!)).toEqual({ provider: "guest", externalId: null });
    expect(ctx.identity(bot.id)).toEqual({ provider: "bot", externalId: null });
    expect(ctx.identity("m_inconnu")).toBeNull();

    // L'identifiant externe ne part vers aucun client, pas même son propriétaire.
    for (const c of [alice, zoe]) expect(JSON.stringify(c.conn.received)).not.toContain("987654321");

    await zoe.request({ t: "leave" });
    expect(ctx.identity(joined.memberId)).toBeNull();
  });
});
