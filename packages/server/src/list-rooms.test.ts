import { describe, expect, it } from "vitest";
import { rps } from "./__fixtures__/rps.js";
import { createTestServer } from "./testing.js";

async function roomWith(test: ReturnType<typeof createTestServer>, names: string[]) {
  const host = test.client();
  const { code } = await host.create("player", names[0]);
  for (const name of names.slice(1)) await test.client().join(code, name);
  return { host, code };
}

describe("GameServer.listRooms", () => {
  it("liste les salons dans l'ordre de création, sans ceux qui ont fermé", async () => {
    const test = createTestServer({ game: rps });
    expect(test.server.listRooms()).toEqual([]);
    const a = await roomWith(test, ["A"]);
    const b = await roomWith(test, ["B"]);
    expect(test.server.listRooms().map((r) => r.code)).toEqual([a.code, b.code]);
    test.server.closeRoom(a.code);
    expect(test.server.listRooms().map((r) => r.code)).toEqual([b.code]);
  });

  it("filtre sur les réglages comme sur l'état du salon", async () => {
    const test = createTestServer({ game: rps });
    await roomWith(test, ["A"]);
    const long = await roomWith(test, ["B"]);
    await long.host.lobby({ op: "settings", settings: { rounds: 9 } });
    const found = test.server.listRooms((r) => (r.info().settings as { rounds: number }).rounds > 5);
    expect(found.map((r) => r.code)).toEqual([long.code]);
  });

  it("isJoinable écarte les salons pleins, verrouillés ou en partie", async () => {
    const test = createTestServer({ game: rps });
    const open = await roomWith(test, ["A", "B"]);
    await roomWith(test, ["C", "D", "E", "F"]); // 4 joueurs : complet
    const locked = await roomWith(test, ["G"]);
    await locked.host.lobby({ op: "lock", locked: true });
    const playing = await roomWith(test, ["H", "I"]);
    await playing.host.lobby({ op: "start" });
    const joinable = () => test.server.listRooms((r) => r.isJoinable).map((r) => r.code);
    expect(joinable()).toEqual([open.code]);
    await playing.host.lobby({ op: "end" });
    expect(joinable()).toEqual([open.code, playing.code]);
  });
});
