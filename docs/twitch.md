# Twitch

Le paquet `@gamecore/twitch` relie un jeu à Twitch. Tout se passe **côté serveur** : aucun jeton Twitch n'atteint le
navigateur.

| Brique              | Pour quoi faire                                                                      |
| ------------------- | ------------------------------------------------------------------------------------ |
| `createTwitchApi`   | OAuth2 et API Helix ; App Access Token demandé, partagé et renouvelé automatiquement |
| `createTwitchLogin` | Connexion (`state` + PKCE), puis autorisations demandées au moment où elles servent  |
| `createTickets`     | Tickets à usage unique pour entrer dans un salon sans exposer de jeton               |
| `createChatReader`  | Lire le chat de plusieurs chaînes en même temps                                      |
| `createChatSender`  | Écrire dans les chats sans dépasser les limites de Twitch                            |
| `createFakeTwitch`  | Faux Twitch local, pour les tests et le développement                                |

## Mise en place

1. Sur la [console développeur](https://dev.twitch.tv/console), crée une application **confidentielle**. Ajoute l'URL de
   retour, par exemple `https://monjeu.fr/auth/twitch`.
2. Crée un compte Twitch pour le bot, connecte-le une fois avec les autorisations `TWITCH_SCOPES.bot`, et garde son
   identifiant.
3. Utilise une **autre application pour le développement** : un conduit n'alimente qu'un lecteur à la fois, et un
   serveur de développement volerait les messages de la production.

| Autorisations             | Demandées à                 | Quand                 |
| ------------------------- | --------------------------- | --------------------- |
| `TWITCH_SCOPES.login`     | tout le monde               | connexion (aucune)    |
| `TWITCH_SCOPES.bot`       | le compte du bot            | une seule fois        |
| `TWITCH_SCOPES.channel`   | le streamer qui veut le bot | « Ajouter le bot »    |
| `TWITCH_SCOPES.moderator` | un modérateur               | accès à la modération |

Le bot n'a pas besoin d'être modérateur.

## Connexion et entrée dans un salon

```mermaid
sequenceDiagram
  participant N as Navigateur
  participant S as Serveur du jeu
  participant T as Twitch
  N->>S: GET /auth/login
  S->>S: begin() : state + PKCE, gardés dans la session
  S-->>N: redirection vers Twitch
  N->>T: accepte
  T-->>N: retour /auth/twitch?code&state
  N->>S: code, state
  S->>T: complete() : échange du code, lecture du compte
  S-->>N: cookie de session du jeu (HttpOnly)
  N->>S: POST /api/ticket
  S-->>N: ticket (usage unique, 60 s)
  N->>S: join { code, credential: ticket }
```

```ts
import { TWITCH_AVATAR_HOSTS, TWITCH_SCOPES } from "@gamecore/twitch";
import { createTickets, createTwitchApi, createTwitchLogin, twitchIdentity } from "@gamecore/twitch/server";

const api = createTwitchApi({ clientId, clientSecret });
const login = createTwitchLogin({ api, redirectUri });
const tickets = createTickets();

const game = new GameServer({
  game: monJeu,
  requireAuth: true,
  authenticate: tickets.authenticate,
  avatarPolicy: { hosts: [...TWITCH_AVATAR_HOSTS], maxEmojiLength: 2 },
});

// départ : garder `pending` dans la session, puis rediriger vers `url`
const { url, pending } = await login.begin(TWITCH_SCOPES.login);
// retour : retirer `pending` de la session AVANT l'appel (usage unique)
const { user, token } = await login.complete(pending, { code, state });
await api.revokeToken(token.accessToken); // l'identité suffit, le jeton ne sert plus
// entrée dans un salon
const ticket = tickets.issue(twitchIdentity(user));
```

La session et son cookie restent à la charge du jeu.

## Lire les chats

```ts
const reader = createChatReader({
  api,
  botUserId,
  logger,
  onMessage: (m) => countVote(m.chatterId, m.text, m.at),
  onStatus: (online) => showBanner(!online),
  onRevoked: (userId) => markBotRemoved(userId),
});
reader.start();
const status = await reader.join(channelId, ctx.roomId); // "active", "unauthorized" ou "unavailable"
await reader.leave(channelId, ctx.roomId);
```

- `join` et `leave` comptent les salons : une chaîne présente dans deux salons n'a qu'un abonnement.
- `m.at` est l'**horodatage de Twitch**, pas l'heure de réception.
- En **Shared Chat**, un message est recopié dans plusieurs chats : dédoublonner par `chatterId`, et lire la chaîne
  d'origine dans `sourceChannelId`.
- Une notification livrée deux fois n'est transmise qu'une fois.
- Pendant une coupure, les messages sont **perdus** : Twitch ne les rejoue pas. Prévenir les joueurs avec `onStatus`.

Pourquoi un conduit : Twitch refuse un App Access Token sur une WebSocket simple. Le conduit porte les abonnements, et
notre session WebSocket en est l'unique shard. Après une coupure, il suffit de rattacher la nouvelle session.

## Écrire dans les chats

```ts
const sender = createChatSender({ api, botUserId, logger });
void sender.send(channelId, "VOTEZ ! Tapez un chiffre de 1 à 4.", { priority: 10 });
void sender.send(channelId, "Plus que 30 secondes !", { ttlMs: 5000 }); // inutile en retard : abandonné
```

Sans statut de modérateur, Twitch accepte 1 message par seconde et par chaîne, et 20 par 30 s au total. **Dépasser la
limite rend le bot muet pendant une heure** : une seule file sert toutes les chaînes et reste en dessous (18 par 30 s).
En Shared Chat, un message ne part que dans le chat visé (`for_source_only`).

## Tests

```ts
import { createFakeTwitch } from "@gamecore/twitch/testing"; // nécessite le paquet `ws`

const twitch = await createFakeTwitch();
const api = createTwitchApi({ ...twitch.credentials, apiBase: twitch.apiBase, authBase: twitch.authBase });
twitch.grant("lea", ["channel:bot"]);
twitch.say("lea", "viewer1", "3", { sharedWith: ["max"], twice: true });
twitch.drop(); // coupure brutale
```

Le faux Twitch applique les règles du vrai : code à usage unique, PKCE, autorisations, rattachement en 10 s, doublons
refusés, limites d'envoi. Il ne remplace pas un essai sur de vraies chaînes avant une mise en production.

Références : [conduits](https://dev.twitch.tv/docs/eventsub/handling-conduit-events/),
[WebSocket](https://dev.twitch.tv/docs/eventsub/handling-websocket-events/),
[chat](https://dev.twitch.tv/docs/chat/), [autorisations](https://dev.twitch.tv/docs/authentication/scopes/).
