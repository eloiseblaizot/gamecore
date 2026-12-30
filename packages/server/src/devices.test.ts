import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rps, type RpsPrivate, type RpsPublic } from "./__fixtures__/rps.js";
import type { ServerModule } from "./modules/module.js";
import { createTestServer, type TestClient } from "./testing.js";

type Client = TestClient<RpsPublic, RpsPrivate>;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Alice (compte vérifié) a créé le salon sur son PC ; Bob l'a rejointe. */
async function setup(maxDevicesPerMember?: number, modules: ServerModule[] = []) {
  const test = createTestServer({
    game: rps,
    modules,
    maxDevicesPerMember,
    authenticate: async (credential) => ({ provider: "twitch", externalId: credential, name: credential }),
  });
  const enter = async (code: string, who: string, device?: string) => {
    const client: Client = test.client();
    const welcome = await client.request<{ memberId: string; token: string }>({
      t: "join",
      code,
      profile: { name: "x" },
      credential: who,
      device,
    });
    return { client, ...welcome };
  };
  const pc: Client = test.client();
  const created = await pc.request<{ code: string; memberId: string; token: string }>({
    t: "create",
    as: "player",
    credential: "alice",
    device: "stream",
  });
  const { code } = created;
  const bob = await enter(code, "bob");
  return { ...test, enter, code, pc, alice: created, bob };
}

const byes = (c: Client) => c.messages("bye").map((m) => m.reason);

describe("plusieurs appareils par membre", () => {
  it("par défaut, un second appareil remplace le premier, et son jeton ne marche plus", async () => {
    const { enter, code, pc, alice, client } = await setup();
    const ipad = await enter(code, "alice", "planche");
    expect(ipad.memberId).toBe(alice.memberId);
    expect(byes(pc)).toEqual(["replaced"]);
    expect(ipad.client.sync().you).toEqual({ kind: "player", id: alice.memberId, isHost: true });
    expect(await client().expectError({ t: "resume", code, token: alice.token })).toBe("UNAUTHORIZED");
  });

  it("avec 2, le PC et l'iPad jouent la même personne : même vue privée, mêmes droits", async () => {
    const { enter, code, pc, alice, bob } = await setup(2);
    const ipad = await enter(code, "alice", "planche");
    expect(byes(pc)).toEqual([]);
    expect(bob.client.sync().room.members).toHaveLength(2);
    expect(pc.sync().you).toEqual({
      kind: "player",
      id: alice.memberId,
      isHost: true,
      device: "stream",
      devices: ["stream", "planche"],
    });
    expect(ipad.client.sync().you).toMatchObject({ isHost: true, device: "planche" });
    await pc.lobby({ op: "start" });
    await ipad.client.act({ type: "choose", choice: "rock" });
    expect(pc.sync().game?.private).toEqual({ myChoice: "rock" });
    await expect(pc.act({ type: "choose", choice: "paper" })).rejects.toMatchObject({ code: "RULE" });
    // Les appareils d'un membre ne regardent que lui.
    expect(JSON.stringify(bob.client.conn.received)).not.toContain("planche");
  });

  it("chaque appareil revient avec son propre jeton", async () => {
    const { enter, code, pc, alice, client } = await setup(2);
    const ipad = await enter(code, "alice", "planche");
    pc.disconnect();
    ipad.client.disconnect();
    const [pc2, ipad2]: Client[] = [client(), client()];
    expect((await pc2!.resume(code, alice.token)).memberId).toBe(alice.memberId);
    expect((await ipad2!.resume(code, ipad.token)).memberId).toBe(alice.memberId);
    expect(pc2!.sync().you.devices).toEqual(["stream", "planche"]);
    expect([byes(pc2!), byes(ipad2!)]).toEqual([[], []]);
  });

  it("le même appareil se remplace lui-même ; un troisième prend la place du plus ancien", async () => {
    const { enter, code, pc, bob } = await setup(2);
    const ipad = await enter(code, "alice", "planche");
    const ipadReloaded = await enter(code, "alice", "planche");
    expect([byes(ipad.client), byes(pc)]).toEqual([["replaced"], []]);
    const phone = await enter(code, "alice", "telephone");
    expect([byes(pc), byes(ipadReloaded.client)]).toEqual([["replaced"], []]);
    expect(phone.client.sync().you.devices).toEqual(["planche", "telephone"]);
    expect(bob.client.sync().room.members).toHaveLength(2);
  });

  it("une connexion qui refait son entrée n'est pas remplacée par elle-même", async () => {
    for (const max of [1, 2]) {
      const { pc, code, alice } = await setup(max);
      for (const device of ["stream", "planche"]) {
        const again = await pc.request<{ memberId: string }>({
          t: "join",
          code,
          profile: { name: "x" },
          credential: "alice",
          device,
        });
        expect(again.memberId).toBe(alice.memberId);
      }
      expect(byes(pc)).toEqual([]);
      await pc.lobby({ op: "lock", locked: true });
    }
  });

  it("un appareil déconnecté cède sa place avant un appareil actif", async () => {
    const { enter, code, pc } = await setup(2);
    const ipad = await enter(code, "alice", "planche");
    ipad.client.disconnect();
    await enter(code, "alice", "telephone");
    expect(byes(pc)).toEqual([]);
  });

  it("un appareil peut changer de rôle en reprenant sa session", async () => {
    const { enter, code, pc, alice, client } = await setup(2);
    const ipad = await enter(code, "alice", "planche");
    const again: Client = client();
    await again.request({ t: "resume", code, token: alice.token, device: "planche" });
    expect(again.sync().you).toMatchObject({ device: "planche", devices: ["planche"] });
    expect([byes(pc), byes(ipad.client)]).toEqual([["replaced"], ["replaced"]]);
  });

  it("le membre reste présent tant qu'un appareil est connecté", async () => {
    const { enter, code, pc, bob } = await setup(2);
    const ipad = await enter(code, "alice", "planche");
    const connected = () => bob.client.sync().room.members[0]!.connected;
    pc.disconnect();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(connected()).toBe(true);
    ipad.client.disconnect();
    expect(connected()).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(bob.client.sync().room.members).toHaveLength(1);
  });

  it("partir ou être expulsé vaut pour tous les appareils", async () => {
    const { enter, code, pc, alice, bob, client } = await setup(2);
    const ipad = await enter(code, "alice", "planche");
    const bobPad = await enter(code, "bob", "planche");
    await pc.lobby({ op: "kick", memberId: bob.memberId });
    expect([byes(bob.client), byes(bobPad.client)]).toEqual([["kicked"], ["kicked"]]);
    expect(await client().expectError({ t: "resume", code, token: bobPad.token })).toBe("UNAUTHORIZED");
    await ipad.client.request({ t: "leave" });
    expect([byes(pc), byes(ipad.client)]).toEqual([["left"], ["left"]]);
    expect(await client().expectError({ t: "resume", code, token: alice.token })).toBe("UNAUTHORIZED");
  });

  it("indique l'appareil aux modules, et refuse un nom fantaisiste", async () => {
    const seen: (string | null)[] = [];
    const spy: ServerModule = { name: "spy", onAttach: (_ctx, r) => void seen.push(r.device) };
    const { enter, code } = await setup(2, [spy]);
    await enter(code, "alice", "planche");
    expect(seen).toEqual(["stream", null, "planche"]);
    await expect(enter(code, "alice", "<b>")).rejects.toThrow();
  });
});
