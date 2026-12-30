import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTwitchApi, TwitchError } from "./api.js";
import { createTickets, createTwitchLogin, twitchIdentity } from "./login.js";
import { TWITCH_SCOPES } from "./shared.js";
import { createFakeTwitch, type FakeTwitch } from "./testing.js";

let twitch: FakeTwitch;
let now = 1_000_000;
const clock = { now: () => now, setTimeout: () => 0, clearTimeout: () => {} };

beforeEach(async () => {
  twitch = await createFakeTwitch();
  now = 1_000_000;
});
afterEach(() => twitch.close());

const makeApi = (extra: { clientSecret?: string } = {}) =>
  createTwitchApi({
    ...twitch.credentials,
    ...extra,
    apiBase: twitch.apiBase,
    authBase: twitch.authBase,
    clock,
  });
const makeLogin = () =>
  createTwitchLogin({ api: makeApi(), redirectUri: "http://jeu.test/auth/twitch", clock });

/** Suit la redirection de Twitch comme le ferait un navigateur. */
async function visit(url: string, as: string) {
  const res = await fetch(url, { redirect: "manual", headers: { Cookie: `fake_twitch_user=${as}` } });
  const back = new URL(res.headers.get("location")!);
  return { code: back.searchParams.get("code"), state: back.searchParams.get("state") };
}

const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: unknown) => (e as TwitchError).status,
  );

describe("connexion Twitch", () => {
  it("connecte un compte sans demander d'autorisation", async () => {
    const login = makeLogin();
    const { url, pending } = await login.begin(TWITCH_SCOPES.login);
    expect(new URL(url).searchParams.get("scope")).toBe("");
    const { user, token } = await login.complete(pending, await visit(url, "Lea"));
    expect(user).toEqual({
      id: twitch.id("lea"),
      login: "lea",
      displayName: "Lea",
      avatarUrl: "https://static-cdn.jtvnw.net/fake/lea.png",
    });
    expect(token.scopes).toEqual([]);
    expect(twitchIdentity(user)).toMatchObject({ provider: "twitch", externalId: user.id, name: "Lea" });
  });

  it("refuse un state falsifié, absent ou expiré, et un refus de l'utilisateur", async () => {
    const login = makeLogin();
    const { url, pending } = await login.begin([]);
    const back = await visit(url, "lea");
    expect(await status(login.complete(pending, { ...back, state: "autre" }))).toBe(400);
    expect(await status(login.complete(pending, { code: back.code }))).toBe(400);
    expect(await status(login.complete(null, back))).toBe(400);
    expect(await status(login.complete(pending, await visit(url, "refuser")))).toBe(403);
    now += 11 * 60_000;
    expect(await status(login.complete(pending, back))).toBe(400);
  });

  it("un code volé ne sert à rien sans le vérificateur PKCE, ni deux fois", async () => {
    const login = makeLogin();
    const { url, pending } = await login.begin([]);
    const stolen = await visit(url, "lea");
    expect(await status(login.complete({ ...pending, codeVerifier: "x".repeat(64) }, stolen))).toBe(401);
    const back = await visit(url, "lea");
    expect(await status(login.complete(pending, back))).toBe(200);
    expect(await status(login.complete(pending, back))).toBe(401);
  });

  it("lit les chaînes d'un modérateur, page après page, puis révoque le jeton", async () => {
    twitch.setModerator("modo", ["a", "b", "c", "d", "e"]);
    const api = makeApi();
    const login = createTwitchLogin({ api, redirectUri: "http://jeu.test/auth/twitch", clock });
    const { url, pending } = await login.begin(TWITCH_SCOPES.moderator);
    const { user, token } = await login.complete(pending, await visit(url, "modo"));
    const channels = await api.getModeratedChannels(token.accessToken, user.id);
    expect(channels).toEqual(["a", "b", "c", "d", "e"].map((c) => twitch.id(c)));
    await api.revokeToken(token.accessToken);
    await api.revokeToken(token.accessToken); // déjà révoqué : sans erreur
    expect(await status(api.getModeratedChannels(token.accessToken, user.id))).toBe(401);
  });
});

describe("API", () => {
  it("partage un seul App Access Token entre des appels simultanés et le renouvelle avant la fin", async () => {
    await twitch.close();
    twitch = await createFakeTwitch({ appTokenSeconds: 3600 });
    const api = makeApi();
    await Promise.all([api.getUsers(["1"]), api.getStreams(["1"]), api.getAppToken()]);
    expect(twitch.stats.tokenRequests).toBe(1);
    now += 49 * 60_000;
    await api.getAppToken();
    expect(twitch.stats.tokenRequests).toBe(1);
    now += 2 * 60_000;
    await api.getAppToken();
    expect(twitch.stats.tokenRequests).toBe(2);
  });

  it("lit les comptes, les directs et les réglages du chat", async () => {
    const api = makeApi();
    twitch.setLive("lea", true);
    twitch.setChatSettings("lea", { subscriber_mode: true, follower_mode: true, follower_mode_duration: 10 });
    const ids = [twitch.id("lea"), twitch.id("max")];
    expect((await api.getUsers([...ids, ...ids])).map((u) => u.login)).toEqual(["lea", "max"]);
    expect(await api.getUserByLogin("LEA")).toMatchObject({ id: ids[0] });
    expect(await api.getUserByLogin("inconnu")).toBeNull();
    expect(await api.getUserByLogin("a b&c")).toBeNull();
    expect((await api.getStreams(ids)).map((s) => s.userId)).toEqual([ids[0]]);
    expect(await api.getChatSettings(ids[0]!)).toEqual({
      emoteMode: false,
      followerMode: true,
      followerMinutes: 10,
      subscriberMode: true,
      slowMode: false,
      slowSeconds: null,
    });
  });

  it("n'expose jamais le secret, et signale Twitch injoignable", async () => {
    const api = makeApi({ clientSecret: "mauvais-secret" });
    const err = await api.getAppToken().catch((e: unknown) => e as TwitchError);
    expect(err).toBeInstanceOf(TwitchError);
    expect(String(err)).not.toContain("mauvais-secret");
    const down = createTwitchApi({ ...twitch.credentials, authBase: "http://127.0.0.1:1" });
    expect(await status(down.getAppToken())).toBe(502);
  });
});

describe("tickets d'entrée", () => {
  const identity = { provider: "twitch", externalId: "42", name: "Lea" };
  const meta = { ip: null, origin: null, userAgent: null };

  it("ne servent qu'une fois, pendant une minute", async () => {
    const tickets = createTickets({ clock });
    const ticket = tickets.issue(identity);
    expect(await tickets.authenticate(ticket, meta)).toEqual(identity);
    expect(await tickets.authenticate(ticket, meta)).toBeNull();
    expect(await tickets.authenticate("inconnu", meta)).toBeNull();
    const late = tickets.issue(identity);
    now += 60_001;
    expect(await tickets.authenticate(late, meta)).toBeNull();
  });

  it("restent en nombre borné", async () => {
    const tickets = createTickets({ clock, max: 2 });
    const [a, b, c] = [tickets.issue(identity), tickets.issue(identity), tickets.issue(identity)];
    expect(await tickets.authenticate(a, meta)).toBeNull();
    expect(await tickets.authenticate(b, meta)).toEqual(identity);
    expect(await tickets.authenticate(c, meta)).toEqual(identity);
  });
});
