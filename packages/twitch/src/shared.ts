/** Éléments communs au serveur et au navigateur : adresses de Twitch, scopes, utilisateur. */

/** API REST de Twitch (Helix). */
export const TWITCH_API = "https://api.twitch.tv/helix";
/** Serveur d'autorisation OAuth2 de Twitch. */
export const TWITCH_AUTH = "https://id.twitch.tv/oauth2";
/** WebSocket EventSub. */
export const TWITCH_EVENTSUB_WS = "wss://eventsub.wss.twitch.tv/ws";
/** Fournisseur d'identité inscrit sur les membres connectés avec Twitch. */
export const TWITCH_PROVIDER = "twitch";
/** Hôte des avatars : à autoriser dans `GameServerOptions.avatarPolicy`. */
export const TWITCH_AVATAR_HOSTS = ["static-cdn.jtvnw.net"] as const;

/**
 * Autorisations à demander, chacune au moment où elle sert : ne jamais réclamer l'accès au
 * chat à quelqu'un qui veut seulement se connecter.
 */
export const TWITCH_SCOPES = {
  /** Se connecter (identifiant, pseudo, avatar) : aucune autorisation. */
  login: [],
  /** Compte du bot, une seule fois : lire et écrire dans les chats en son nom. */
  bot: ["user:bot", "user:read:chat", "user:write:chat"],
  /** Un streamer accueille le bot dans son chat (sans le nommer modérateur). */
  channel: ["channel:bot"],
  /** Un modérateur prouve quelles chaînes il modère. */
  moderator: ["user:read:moderated_channels"],
} as const satisfies Record<string, readonly string[]>;

export interface TwitchUser {
  id: string;
  login: string;
  displayName: string;
  avatarUrl: string | null;
}

/** Un message lu dans un chat. */
export interface TwitchChatMessage {
  /** Identifiant du message (celui de cette copie, en Shared Chat). */
  messageId: string;
  /** Chaîne où le message a été lu. */
  channelId: string;
  chatterId: string;
  chatterLogin: string;
  chatterName: string;
  text: string;
  /** Horodatage de Twitch (ms), et non l'heure de réception. */
  at: number;
  /**
   * Shared Chat (stream ensemble) : un même message est recopié dans plusieurs chats. Chaîne et
   * message d'origine, `null` si le message a été écrit dans ce chat.
   */
  sourceChannelId: string | null;
  sourceMessageId: string | null;
}
