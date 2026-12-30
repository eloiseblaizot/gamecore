/**
 * Connexion Twitch côté serveur (flux « authorization code ») et tickets d'entrée.
 *
 * Aucun jeton Twitch n'atteint le navigateur : le serveur échange le code, lit l'identité, puis
 * ouvre SA propre session (cookie `HttpOnly`, à la charge du jeu). Pour entrer dans un salon, la
 * page demande au serveur un ticket à usage unique et le présente comme `credential`.
 */

import { generateToken, timingSafeEqual } from "@gamecore/core";
import { systemClock, type Authenticator, type Clock, type VerifiedIdentity } from "@gamecore/server";
import { TwitchError, type TwitchApi, type TwitchUserToken } from "./api.js";
import { TWITCH_PROVIDER, type TwitchUser } from "./shared.js";

/** À garder côté serveur, lié à la session du navigateur, entre le départ et le retour de Twitch. */
export interface PendingLogin {
  state: string;
  codeVerifier: string;
  scopes: string[];
  expiresAt: number;
}

/** Identité gamecore d'un compte Twitch. */
export function twitchIdentity(user: TwitchUser): VerifiedIdentity {
  return { provider: TWITCH_PROVIDER, externalId: user.id, name: user.displayName, avatar: user.avatarUrl };
}

export interface TwitchLoginOptions {
  api: TwitchApi;
  /** URL de retour, identique à celle de la console développeur Twitch. */
  redirectUri: string;
  /** Temps laissé pour accepter sur Twitch (10 min par défaut). */
  ttlMs?: number;
  clock?: Clock;
}

export function createTwitchLogin(options: TwitchLoginOptions) {
  const { api, redirectUri } = options;
  const clock = options.clock ?? systemClock;

  return {
    /** Prépare une demande : `url` où envoyer le navigateur, `pending` à garder dans sa session. */
    async begin(
      scopes: readonly string[],
      extra: { forceVerify?: boolean } = {},
    ): Promise<{ url: string; pending: PendingLogin }> {
      const state = generateToken();
      const codeVerifier = generateToken(48);
      const url = api.authorizeUrl({
        redirectUri,
        scopes,
        state,
        codeChallenge: await challenge(codeVerifier),
        forceVerify: extra.forceVerify,
      });
      const expiresAt = clock.now() + (options.ttlMs ?? 10 * 60_000);
      return { url, pending: { state, codeVerifier, scopes: [...scopes], expiresAt } };
    },

    /**
     * Termine la demande au retour de Twitch. `pending` doit être retiré de la session AVANT
     * l'appel (usage unique). Lève une `TwitchError` si le retour ne correspond pas à la
     * demande, si l'utilisateur a refusé, ou s'il manque une autorisation.
     */
    async complete(
      pending: PendingLogin | null | undefined,
      query: { code?: string | null; state?: string | null },
    ): Promise<{ user: TwitchUser; token: TwitchUserToken }> {
      if (!pending || pending.expiresAt < clock.now())
        throw new TwitchError(400, "Cette demande de connexion a expiré, recommence.");
      if (!query.state || !timingSafeEqual(query.state, pending.state))
        throw new TwitchError(400, "Retour de Twitch inattendu, recommence.");
      if (!query.code) throw new TwitchError(403, "Autorisation refusée sur Twitch.");
      const token = await api.exchangeCode(query.code, redirectUri, pending.codeVerifier);
      if (pending.scopes.some((s) => !token.scopes.includes(s)))
        throw new TwitchError(403, "Il manque une autorisation Twitch.");
      return { user: await api.getTokenUser(token.accessToken), token };
    },
  };
}

export interface TicketsOptions {
  /** Durée de validité (60 s par défaut). */
  ttlMs?: number;
  /** Tickets en attente au maximum (10 000 par défaut) : les plus anciens sont évincés. */
  max?: number;
  clock?: Clock;
}

/**
 * Tickets d'entrée à usage unique : `issue(identité)` depuis une route HTTP qui connaît la
 * session, `authenticate` à passer au `GameServer`.
 */
export function createTickets(options: TicketsOptions = {}) {
  const clock = options.clock ?? systemClock;
  const ttl = options.ttlMs ?? 60_000;
  const max = options.max ?? 10_000;
  const tickets = new Map<string, { identity: VerifiedIdentity; expiresAt: number }>();

  const authenticate: Authenticator = (credential) => {
    const ticket = tickets.get(credential);
    tickets.delete(credential);
    return Promise.resolve(ticket && ticket.expiresAt >= clock.now() ? ticket.identity : null);
  };
  return {
    issue(identity: VerifiedIdentity): string {
      const now = clock.now();
      // Map conserve l'ordre d'insertion : les plus anciens, donc les premiers expirés, d'abord.
      for (const [key, t] of tickets) {
        if (t.expiresAt >= now && tickets.size < max) break;
        tickets.delete(key);
      }
      const ticket = generateToken();
      tickets.set(ticket, { identity, expiresAt: now + ttl });
      return ticket;
    },
    authenticate,
  };
}

async function challenge(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
