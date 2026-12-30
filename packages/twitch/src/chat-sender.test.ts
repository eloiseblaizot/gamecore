import { silentLogger } from "@gamecore/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TwitchError, type SentMessage } from "./api.js";
import { createChatSender } from "./chat-sender.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(
  reply: () => Promise<SentMessage> = async () => ({ sent: true, messageId: "m", dropReason: null }),
) {
  const log: { channel: string; text: string; at: number }[] = [];
  const t0 = Date.now();
  const api = {
    sendChatMessage: vi.fn((channel: string, _bot: string, text: string) => {
      log.push({ channel, text, at: Date.now() - t0 });
      return reply();
    }),
  };
  const sender = createChatSender({ api, botUserId: "bot", logger: silentLogger });
  return { sender, log };
}

describe("createChatSender", () => {
  it("envoie aussitôt sur des chaînes différentes, mais espace les messages d'une même chaîne", async () => {
    const { sender, log } = setup();
    void sender.send("a", "1");
    void sender.send("b", "1");
    void sender.send("a", "2");
    expect(log.map((m) => m.channel)).toEqual(["a", "b"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(log).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(log[2]).toMatchObject({ channel: "a", text: "2" });
  });

  it("ne dépasse jamais les limites de Twitch, et n'oublie personne", async () => {
    const { sender, log } = setup();
    const results = Array.from({ length: 48 }, (_, i) =>
      sender.send(`c${i % 8}`, `m${i}`, { ttlMs: 300_000 }),
    );
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await Promise.all(results)).toEqual(Array(48).fill(true));
    for (const { at, channel } of log) {
      expect(log.filter((m) => m.at >= at && m.at < at + 30_000).length).toBeLessThanOrEqual(20);
      expect(log.filter((m) => m.channel === channel && m.at >= at && m.at < at + 1000)).toHaveLength(1);
    }
  });

  it("fait passer l'ouverture du vote devant les messages en attente", async () => {
    const { sender, log } = setup();
    void sender.send("a", "premier");
    void sender.send("a", "bavardage");
    void sender.send("a", "VOTEZ", { priority: 10 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(log.map((m) => m.text)).toEqual(["premier", "VOTEZ", "bavardage"]);
  });

  it("abandonne un message devenu inutile", async () => {
    const { sender, log } = setup();
    void sender.send("a", "1");
    const late = sender.send("a", "plus que 30 secondes", { ttlMs: 500 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await late).toBe(false);
    expect(log).toHaveLength(1);
  });

  it("ne rejette pas quand Twitch refuse, et continue avec les suivants", async () => {
    let first = true;
    const { sender } = setup(async () => {
      if (!first) return { sent: false, messageId: null, dropReason: "automod_held" };
      first = false;
      throw new TwitchError(403, "non");
    });
    const results = [sender.send("a", "1"), sender.send("b", "2")];
    expect(await Promise.all(results)).toEqual([false, false]);
  });

  it("tronque un message trop long et s'arrête proprement", async () => {
    const { sender, log } = setup();
    void sender.send("a", "é".repeat(600));
    expect(log[0]!.text).toHaveLength(500);
    const waiting = sender.send("a", "2");
    sender.close();
    expect(await waiting).toBe(false);
    expect(await sender.send("a", "3")).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(log).toHaveLength(1);
  });
});
