/**
 * File d'envoi des messages du bot, commune à toutes les chaînes.
 *
 * Sans statut de modérateur ni de VIP, Twitch accepte 1 message par seconde et par chaîne, et 20
 * par 30 s au total. Dépasser la limite rend le bot muet pendant UNE HEURE : la file reste
 * volontairement en dessous, fait passer les messages prioritaires (ouverture d'un vote) avant
 * les autres, et abandonne un message devenu inutile plutôt que de l'envoyer en retard.
 */

import { systemClock, type Clock, type Logger } from "@gamecore/server";
import { TwitchError, type TwitchApi } from "./api.js";

export interface ChatSenderOptions {
  api: Pick<TwitchApi, "sendChatMessage">;
  botUserId: string;
  logger: Logger;
  clock?: Clock;
  /** Messages par fenêtre de 30 s, toutes chaînes confondues (18 par défaut, Twitch en accepte 20). */
  per30s?: number;
  /** Écart minimal entre deux messages d'une même chaîne (1,1 s par défaut). */
  channelGapMs?: number;
}

export interface SendOptions {
  /** Les plus grands passent devant (0 par défaut). */
  priority?: number;
  /** Au-delà de ce délai d'attente, le message est abandonné (30 s par défaut). */
  ttlMs?: number;
}

/** Longueur max d'un message de chat (limite de Twitch). */
export const MAX_CHAT_MESSAGE = 500;

interface Queued {
  channelId: string;
  text: string;
  priority: number;
  expiresAt: number;
  resolve(sent: boolean): void;
}

const WINDOW_MS = 30_000;

export function createChatSender(options: ChatSenderOptions) {
  const clock = options.clock ?? systemClock;
  const per30s = options.per30s ?? 18;
  const gap = options.channelGapMs ?? 1100;
  let queue: Queued[] = [];
  let recent: number[] = [];
  const lastByChannel = new Map<string, number>();
  let timer: unknown = null;
  let closed = false;

  function pump(): void {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    if (closed) return;
    const now = clock.now();
    recent = recent.filter((t) => t > now - WINDOW_MS);
    for (const [channel, at] of lastByChannel) if (at <= now - gap) lastByChannel.delete(channel);
    for (const m of queue) if (m.expiresAt < now) m.resolve(false);
    queue = queue.filter((m) => m.expiresAt >= now);

    // La file est triée : on envoie le premier message dont la chaîne est disponible.
    while (recent.length < per30s) {
      const index = queue.findIndex((m) => !lastByChannel.has(m.channelId));
      if (index < 0) break;
      const [message] = queue.splice(index, 1);
      recent.push(now);
      lastByChannel.set(message!.channelId, now);
      void deliver(message!);
    }
    if (queue.length === 0) return;
    const next =
      recent.length >= per30s
        ? recent[0]! + WINDOW_MS
        : Math.min(...queue.map((m) => (lastByChannel.get(m.channelId) ?? now) + gap));
    timer = clock.setTimeout(pump, Math.max(1, next - now + 1));
  }

  async function deliver(message: Queued): Promise<void> {
    try {
      const res = await options.api.sendChatMessage(message.channelId, options.botUserId, message.text);
      if (!res.sent) {
        options.logger.warn("message du bot non publié par Twitch", {
          channel: message.channelId,
          reason: res.dropReason,
        });
      }
      message.resolve(res.sent);
    } catch (err) {
      options.logger.warn("envoi impossible dans un chat", {
        channel: message.channelId,
        status: err instanceof TwitchError ? err.status : undefined,
      });
      message.resolve(false);
    }
  }

  return {
    /** Met un message en file. La promesse indique s'il a été publié ; elle ne rejette jamais. */
    send(channelId: string, text: string, opts: SendOptions = {}): Promise<boolean> {
      if (closed) return Promise.resolve(false);
      return new Promise((resolve) => {
        const priority = opts.priority ?? 0;
        const message: Queued = {
          channelId,
          text: [...text].slice(0, MAX_CHAT_MESSAGE).join(""),
          priority,
          expiresAt: clock.now() + (opts.ttlMs ?? 30_000),
          resolve,
        };
        // Insertion après les messages de priorité égale ou supérieure : premier arrivé, premier servi.
        const at = queue.findIndex((m) => m.priority < priority);
        queue.splice(at < 0 ? queue.length : at, 0, message);
        pump();
      });
    },
    get pending(): number {
      return queue.length;
    },
    close(): void {
      closed = true;
      if (timer !== null) clock.clearTimeout(timer);
      for (const m of queue) m.resolve(false);
      queue = [];
    },
  };
}
