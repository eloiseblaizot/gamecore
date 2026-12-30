import { silentLogger, type Clock } from "@gamecore/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTwitchApi } from "./api.js";
import { createChatReader, type ChatReader, type ChatReaderOptions } from "./chat-reader.js";
import type { TwitchChatMessage } from "./shared.js";
import { createFakeTwitch, type FakeTwitch } from "./testing.js";

let twitch: FakeTwitch;
let readers: ChatReader[] = [];

beforeEach(async () => {
  twitch = await createFakeTwitch();
  twitch.grant("lebot", ["user:bot", "user:read:chat", "user:write:chat"]);
  for (const c of ["lea", "max", "zoe"]) twitch.grant(c, ["channel:bot"]);
});
afterEach(async () => {
  for (const r of readers) r.stop();
  readers = [];
  await twitch.close();
});

/** Vraie horloge, mais les attentes de reconnexion sont 20 fois plus courtes. */
const fast: Clock = {
  now: () => Date.now(),
  setTimeout: (cb, ms) => setTimeout(cb, ms / 20),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

function reader(options: Partial<ChatReaderOptions> = {}) {
  const messages: TwitchChatMessage[] = [];
  const status: boolean[] = [];
  const revoked: string[] = [];
  const api = createTwitchApi({
    ...twitch.credentials,
    apiBase: twitch.apiBase,
    authBase: twitch.authBase,
  });
  const r = createChatReader({
    api,
    botUserId: twitch.id("lebot"),
    logger: silentLogger,
    wsUrl: twitch.wsUrl,
    onMessage: (m) => messages.push(m),
    onStatus: (s) => status.push(s),
    onRevoked: (id) => revoked.push(id),
    ...options,
  });
  readers.push(r);
  return { r, api, messages, status, revoked, texts: () => messages.map((m) => m.text) };
}

async function online(options?: Partial<ChatReaderOptions>) {
  const t = reader(options);
  t.r.start();
  await vi.waitFor(() => expect(t.r.online).toBe(true));
  return t;
}

describe("createChatReader", () => {
  it("lit plusieurs chats, avec l'horodatage de Twitch", async () => {
    const { r, messages } = await online();
    expect(await r.join(twitch.id("lea"), "salon")).toBe("active");
    expect(await r.join(twitch.id("max"), "salon")).toBe("active");
    const at = Date.now() - 4321;
    twitch.say("lea", "Viewer1", "3", { at });
    twitch.say("max", "Viewer2", "!2");
    twitch.say("zoe", "Viewer3", "1"); // chaîne non suivie
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[0]).toEqual({
      messageId: expect.any(String),
      channelId: twitch.id("lea"),
      chatterId: twitch.id("viewer1"),
      chatterLogin: "viewer1",
      chatterName: "Viewer1",
      text: "3",
      at,
      sourceChannelId: null,
      sourceMessageId: null,
    });
  });

  it("indique la chaîne d'origine d'un message recopié (Shared Chat)", async () => {
    const { r, messages } = await online();
    await Promise.all([r.join(twitch.id("lea"), "s"), r.join(twitch.id("max"), "s")]);
    twitch.say("lea", "viewer1", "4", { sharedWith: ["max"] });
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    const copy = messages.find((m) => m.channelId === twitch.id("max"))!;
    const original = messages.find((m) => m.channelId === twitch.id("lea"))!;
    expect(copy.sourceChannelId).toBe(twitch.id("lea"));
    expect(copy.sourceMessageId).toBe(original.messageId);
    expect(original.sourceChannelId).toBeNull();
  });

  it("écarte une notification livrée deux fois", async () => {
    const { r, texts } = await online();
    await r.join(twitch.id("lea"), "s");
    twitch.say("lea", "viewer1", "1", { twice: true });
    twitch.say("lea", "viewer1", "fin");
    await vi.waitFor(() => expect(texts()).toContain("fin"));
    expect(texts()).toEqual(["1", "fin"]);
  });

  it("signale un streamer qui n'a pas accueilli le bot, puis réussit une fois l'accord donné", async () => {
    const { r } = await online();
    const channel = twitch.id("nouveau");
    expect(await r.join(channel, "s")).toBe("unauthorized");
    expect(r.status(channel)).toBe("unauthorized");
    twitch.grant("nouveau", ["channel:bot"]);
    expect(await r.join(channel, "s")).toBe("active");
  });

  it("ne se désabonne que quand plus aucun salon n'a besoin du chat", async () => {
    const { r } = await online();
    const lea = twitch.id("lea");
    await Promise.all([r.join(lea, "salon-1"), r.join(lea, "salon-2"), r.join(lea, "salon-2")]);
    expect(twitch.subscribed()).toEqual(["lea"]);
    await r.leave(lea, "salon-1");
    expect(twitch.subscribed()).toEqual(["lea"]);
    await r.leave(lea, "salon-2");
    expect(twitch.subscribed()).toEqual([]);
    expect(r.status(lea)).toBeNull();
  });

  it("supporte un départ et une arrivée simultanés sur la même chaîne", async () => {
    const { r, texts } = await online();
    const lea = twitch.id("lea");
    await r.join(lea, "salon-1");
    const [, status] = await Promise.all([r.leave(lea, "salon-1"), r.join(lea, "salon-2")]);
    expect(status).toBe("active");
    twitch.say("lea", "viewer1", "toujours là");
    await vi.waitFor(() => expect(texts()).toEqual(["toujours là"]));
  });

  it("se rattache après une coupure, sans se réabonner, et prévient de l'interruption", async () => {
    const { r, texts, status } = await online({ clock: fast });
    await r.join(twitch.id("lea"), "s");
    twitch.drop();
    await vi.waitFor(() => expect(r.online).toBe(false));
    twitch.say("lea", "viewer1", "perdu");
    await vi.waitFor(() => expect(r.online).toBe(true));
    twitch.say("lea", "viewer1", "reçu");
    await vi.waitFor(() => expect(texts()).toEqual(["reçu"]));
    expect(status).toEqual([true, false, true]);
    expect(twitch.stats.lost).toBe(1);
  });

  it("change de connexion à la demande de Twitch sans interruption", async () => {
    const { r, texts, status } = await online();
    await r.join(twitch.id("lea"), "s");
    twitch.askReconnect();
    twitch.say("lea", "viewer1", "pendant");
    await vi.waitFor(() => expect(texts()).toEqual(["pendant"]));
    await vi.waitFor(() => expect(twitch.sessions()).toBe(1));
    twitch.say("lea", "viewer1", "après");
    await vi.waitFor(() => expect(texts()).toEqual(["pendant", "après"]));
    expect(status).toEqual([true]);
  });

  it("recrée le conduit s'il a disparu, avec ses abonnements", async () => {
    const { r, texts } = await online({ clock: fast });
    await r.join(twitch.id("lea"), "s");
    twitch.deleteConduit();
    twitch.drop();
    await vi.waitFor(() => expect(twitch.subscribed()).toEqual(["lea"]));
    twitch.say("lea", "viewer1", "de retour");
    await vi.waitFor(() => expect(texts()).toEqual(["de retour"]));
  });

  it("réutilise le conduit d'une exécution précédente et nettoie ses abonnements", async () => {
    const first = await online();
    await Promise.all([first.r.join(twitch.id("lea"), "a"), first.r.join(twitch.id("max"), "a")]);
    first.r.stop(); // le serveur redémarre sans se désabonner
    const second = reader();
    void second.r.join(twitch.id("max"), "b");
    second.r.start();
    await vi.waitFor(() => expect(second.r.status(twitch.id("max"))).toBe("active"));
    expect(twitch.subscribed()).toEqual(["max"]);
    twitch.say("max", "viewer1", "ok");
    await vi.waitFor(() => expect(second.texts()).toEqual(["ok"]));
  });

  it("signale une autorisation retirée", async () => {
    const { r, revoked } = await online();
    const lea = twitch.id("lea");
    await r.join(lea, "s");
    twitch.revoke("lea");
    await vi.waitFor(() => expect(r.status(lea)).toBe("unauthorized"));
    expect(new Set(revoked)).toEqual(new Set([lea]));
  });

  it("redemande un App Access Token refusé", async () => {
    const { r } = await online();
    twitch.expireAppTokens();
    expect(await r.join(twitch.id("lea"), "s")).toBe("active");
    expect(twitch.stats.tokenRequests).toBe(2);
  });

  it("détecte une connexion muette", async () => {
    // Le serveur n'envoie rien pendant 60 s alors que le lecteur attend un signe de vie bien avant.
    await twitch.close();
    twitch = await createFakeTwitch({ keepaliveSeconds: 60 });
    twitch.grant("lebot", ["user:bot", "user:read:chat"]);
    const impatient: Clock = { ...fast, setTimeout: (cb, ms) => setTimeout(cb, ms / 1000) };
    const { status } = await online({ clock: impatient });
    await vi.waitFor(() => expect(status.slice(0, 3)).toEqual([true, false, true]), { timeout: 3000 });
  });

  it("ne perd aucun vote à 500 messages par seconde", async () => {
    const { r, messages } = await online();
    await Promise.all(["lea", "max", "zoe"].map((c) => r.join(twitch.id(c), "s")));
    for (let i = 0; i < 1500; i++) twitch.say(["lea", "max", "zoe"][i % 3]!, `v${i}`, String((i % 8) + 1));
    await vi.waitFor(() => expect(messages).toHaveLength(1500), { timeout: 3000 });
    expect(new Set(messages.map((m) => m.chatterId)).size).toBe(1500);
  });
});
