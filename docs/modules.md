# Modules

gamecore est découpé en briques qu'un jeu active selon ses besoins. Certaines sont toujours là (salon, reprise de
session), d'autres s'ajoutent au serveur (`modules: [...]`) ou côté interface.

| Module                        | Activation                                                 | Rôle                                                         |
| ----------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------ |
| Salon à code                  | toujours                                                   | Code, host, joueurs/spectateurs, réglages, verrou, expulsion |
| Écran de l'hôte               | `client.create("screen")` / `client.watch(code)`           | Écran partagé qui affiche la vue publique                    |
| Manettes (actions)            | toujours                                                   | `client.act(action)` depuis un téléphone                     |
| Manettes (entrées temps réel) | `controllerModule()`                                       | Joystick, boutons maintenus… relayés aux écrans              |
| Chat                          | `chatModule()`                                             | Canaux, audiences secrètes, historique, anti-spam            |
| Transport Socket.io           | `@gamecore/server/socket-io`, `@gamecore/client/socket-io` | Serveur Node classique                                       |
| Transport local               | `@gamecore/client/local`                                   | Serveur dans la page : mode démo, tests                      |
| Transport PartyKit            | 🔜                                                         | Cloudflare Durable Objects                                   |
| Discord (connexion, Activity) | `@gamecore/discord` — voir [discord.md](discord.md)        | Identité vérifiée, jeu lancé dans un salon vocal Discord     |
| Twitch (connexion, chats)     | `@gamecore/twitch` — voir [twitch.md](twitch.md)           | Identité vérifiée, votes et messages dans les chats          |
| Dessin partagé                | `@gamecore/draw` — voir [dessin.md](dessin.md)             | Planche à dessin et vue en direct                            |
| Bots et mode démo             | stratégie `bots` du jeu + `createDemoRoom`                 | Joueurs gérés par le serveur ; partie complète dans la page  |
| Son synthétisé                | `@gamecore/audio` — voir [audio.md](audio.md)              | Bruitages, musique, réglages, sans fichier audio             |
| Vidéo et audio (LiveKit)      | `@gamecore/livekit` — voir [livekit.md](livekit.md)        | Webcams et micros, jetons délivrés par le salon              |

## Salon à code

Intégré au serveur. Codes de 6 caractères tirés avec un générateur cryptographique, dans un alphabet sans
caractères ambigus (`ABCDEFGHJKLMNPQRSTUVWXYZ23456789` : ni 0/O, ni 1/I). Opérations (`client.lobby.*`) :

| Opération                      | Qui      | Quand                                        |
| ------------------------------ | -------- | -------------------------------------------- |
| `start()`                      | host     | salon d'attente, ou fin de partie (revanche) |
| `settings(patch)`              | host     | hors partie                                  |
| `kick(memberId)`               | host     | toujours                                     |
| `promote(memberId)`            | host     | toujours                                     |
| `lock(true / false)`           | host     | toujours                                     |
| `end()`                        | host     | pendant ou après une partie                  |
| `role("player" / "spectator")` | soi-même | hors partie                                  |

Un joueur qui arrive alors que la partie a commencé, ou que toutes les places sont prises, devient spectateur
(`allowSpectators: false` pour l'interdire).

### Plusieurs appareils par membre

Avec `maxDevicesPerMember: 2`, une même personne peut diffuser depuis son PC et jouer sur sa tablette. Chaque appareil
donne son nom, et le compte vérifié (`authenticate`) les relie au même membre :

```ts
const server = new GameServer({ game, authenticate, requireAuth: true, maxDevicesPerMember: 2 });

const client = new GameClient({ transport, device: "stream" }); // sur le PC
await client.join(code, profile, { credential, device: "planche" }); // sur la tablette
client.getState().you?.devices; // ["stream", "planche"]
```

Tous reçoivent les mêmes vues et ont les mêmes droits. Un appareil du même nom remplace le précédent. Côté module,
`recipient.device` et `sender.device` les distinguent. Voir l'[ADR 0006](adr/0006-plusieurs-appareils-par-membre.md).

### Lister les salons

Côté serveur, `gameServer.listRooms(filtre)` renvoie les salons ouverts, par exemple pour une page « parties
publiques » ou un bouton « partie rapide ». `room.isJoinable` indique qu'un nouveau joueur peut entrer maintenant.

```ts
const open = gameServer.listRooms(
  (r) => r.isJoinable && (r.info().settings as MySettings).visibility === "public",
);
```

⚠️ Le code d'un salon suffit pour y entrer : filtrer les parties privées **avant** de publier quoi que ce soit.

## Écran de l'hôte

Un écran est une connexion **sans siège** : il n'apparaît pas dans la liste des membres et ne reçoit que la vue
publique. Deux façons de brancher un écran :

- `client.create("screen")` : crée le salon. Le serveur renvoie un **jeton d'administration** (mémorisé par le client)
  qui donne à cet écran les droits d'host, y compris après un rechargement de page.
- `client.watch(code)` : écran « spectateur » sans droits (une seconde télé, un overlay de stream). Interdit si le
  serveur est configuré avec `allowAnonymousScreens: false`.

Quand le salon est créé par un écran, le premier joueur devient aussi host : il peut lancer la partie depuis son
téléphone (pratique quand l'écran est une télé sans clavier). Au plus `limits.maxScreens` (4) écrans par salon.

## Manettes

### Actions (cas le plus courant)

Un téléphone envoie une action au jeu : `client.act({ type: "answer", choice: 2 })`. Fiable, validée par les règles,
diffusée à tous via l'état. Côté interface, `ControllerButton` réagit dès l'appui du doigt, vibre, et fonctionne au
clavier.

### Entrées temps réel : `controllerModule`

Pour les jeux où l'écran fait tourner la simulation (course, plateforme), les entrées (joystick, gyroscope) sont
**relayées** aux écrans sans passer par l'état du jeu :

```ts
// serveur
controllerModule({
  schema: z.strictObject({ x: z.number().min(-1).max(1), y: z.number().min(-1).max(1) }),
  inputsPerSecond: 30, // au-delà, les entrées sont ignorées sans erreur
  to: "screens", // ou "screens-and-host"
  from: "players", // ou "members" (spectateurs compris)
});

// téléphone
<Joystick onMove={(v) => client.sendInput(v)} rateHz={30} />;

// écran
useControllerInput((from, data) => moveCar(from, data as { x: number; y: number }));
```

Toujours fournir un `schema` : sans lui, n'importe quel JSON (dans la limite de taille) serait relayé à l'écran.

## Chat : `chatModule`

```ts
chatModule({
  maxLength: 280, // en caractères perçus
  history: 50, // renvoyé aux connexions qui arrivent
  messagesPer10s: 5, // anti-spam par membre
  spectatorsCanWrite: true,
  // Canaux et destinataires : « all », une liste de membres, ou null (refusé).
  audience: (channel, sender, ctx) => (channel === "all" ? "all" : null),
});
```

Les messages sont nettoyés (caractères invisibles, retours à la ligne) et leurs destinataires **figés à l'envoi** :
l'historique renvoyé à une connexion qui arrive est filtré selon cette audience. Exemple d'un canal secret (le chat des
participants de DCDS, que le décideur ne voit pas) dans la documentation de [`chat.ts`](../packages/server/src/modules/chat.ts).
Côté interface : `const { messages, send } = useChat()`.

## Transports

| Transport | Serveur                                                    | Client                       |
| --------- | ---------------------------------------------------------- | ---------------------------- |
| Socket.io | `attachSocketIo(io, gameServer)` + `secureSocketIoOptions` | `socketIoTransport(url?)`    |
| Local     | `new GameServer({ game })` dans la page                    | `localTransport(gameServer)` |
| PartyKit  | 🔜                                                         | 🔜                           |

Un transport ne fait que transporter du texte : `GameServer.connect`, `receive`, `disconnect` côté serveur ;
l'interface `ClientTransport` (`connect`, `send`, `close`) côté client. Toute la sécurité est commune.

## Bots et mode démo

Un jeu qui déclare une stratégie `bots` (voir [Créer un jeu](creer-un-jeu.md#bots)) permet à l'host d'ajouter des
bots au salon (`client.lobby.addBot()`, retirés avec `kick`). Ce sont des **joueurs gérés par le serveur** :

- toujours « connectés », jamais host, sans jeton (un salon sans humain n'est pas gardé en vie) ;
- leurs coups passent par `reduce` et le schéma des actions, exactement comme ceux des humains ;
- chaque coup est joué après un délai « humain » ; un coup prévu tient tant que le bot veut jouer le même type
  d'action, et il est recalculé au moment de jouer ;
- leur hasard est séparé de celui de la partie : une même graine rejoue la même partie, bots compris ;
- `maxBotsPerRoom` (8 par défaut) borne leur nombre.

Le **mode démo** fait tourner le serveur dans la page (transport local) avec des bots : une partie complète sans
réseau, avec exactement le serveur de production.

```ts
import { createDemoRoom } from "@gamecore/client/local";

const demo = await createDemoRoom({ game: monJeu, player: { name: "Toi" }, bots: 3 });
// demo.screen : écran partagé (admin) ; demo.player : le joueur humain (host lui aussi)
// <GameProvider client={demo.player}>…</GameProvider> ; demo.close() à la sortie
```

⚠️ En mode démo, le jeu et ses données sont téléchargés par le navigateur : n'y mets pas de secret du mode en ligne.
Le Buzzer utilise une banque de questions distincte pour sa démo, chargée à la demande (`import("./demo.js")`), et un
test de bout en bout vérifie qu'aucun fichier JavaScript servi ne contient les réponses du mode en ligne.

## Écrire un module serveur

```ts
import { GameError } from "@gamecore/core";
import type { ServerModule } from "@gamecore/server";

export function votesModule(): ServerModule {
  return {
    name: "votes",
    handles: ["input"], // types de messages client pris en charge
    handle(ctx, sender, message) {
      if (message.t !== "input" || !sender.member) throw new GameError("FORBIDDEN", "…");
      const votes = ctx.state(() => new Map<string, unknown>()); // état propre au salon
      votes.set(sender.member.id, message.data);
      ctx.send((r) => r.viewer.kind === "screen", { t: "event", name: "votes", data: votes.size });
    },
    onAttach(ctx, recipient) {
      /* envoyer un historique à une connexion qui arrive */
    },
    onMemberLeave(ctx, memberId) {
      ctx.state(() => new Map<string, unknown>()).delete(memberId);
    },
  };
}
```

Un module ne modifie jamais lui-même l'état du jeu : il lit (`ctx.gameState()`, `ctx.members()`…) et envoie des
messages. Les règles restent dans le jeu.

### Relier un membre à son compte : `identity`

`ctx.identity(memberId)` renvoie `{ provider, externalId }` (compte Discord, Twitch…), ou `null` si le membre n'est pas
dans le salon. `externalId` vaut `null` pour un invité ou un bot. Cet identifiant reste **côté serveur** : le salon ne le
publie jamais (`RoomInfo` ne contient que `provider`), et un module ne doit pas l'envoyer aux clients.

### Suivre la partie : `onGameUpdate` et `onRoomClose`

| Hook                | Quand                                                                                |
| ------------------- | ------------------------------------------------------------------------------------ |
| `onAttach`          | une connexion arrive ou revient                                                      |
| `onMemberLeave`     | un membre a définitivement quitté le salon                                           |
| `onGameUpdate(ctx)` | l'état du jeu, le statut du salon ou ses réglages ont changé, **après** la diffusion |
| `onRoomClose(ctx)`  | le salon ferme : libérer les abonnements et minuteurs externes                       |

`onGameUpdate` ne dit pas ce qui a changé : comparer avec ce que le module a déjà traité.

```ts
onGameUpdate(ctx) {
  const phase = (ctx.gameState() as MyState | null)?.phase ?? null;
  const seen = ctx.state(() => ({ phase: null as string | null }));
  if (phase === seen.phase) return;
  seen.phase = phase;
  if (phase === "vote") openVote(ctx);
}
```

Une erreur dans l'un de ces deux hooks est journalisée sans affecter le salon. Si un module répond à chaque mise à jour
par un `dispatch` qui en provoque une autre, la boucle est interrompue après 20 tours et signalée dans les journaux.

### Proposer une action au jeu : `dispatch`

Quand une information est obtenue hors du salon (total de votes d'un chat, réponse d'un service…), le module la
propose sous forme d'**action système** :

```ts
const res = ctx.dispatch({ type: "tally", round: 3, votes: [12, 30, 5] });
if (!res.ok) ctx.logger.warn("total refusé", { code: res.error.code });
```

- Le jeu doit avoir déclaré cette action dans `systemActions` ; sinon elle est refusée (`BAD_REQUEST`).
- Elle passe par `reduce` avec `ctx.actor.kind === "system"`, comme un minuteur, et reste interdite aux clients.
- `dispatch` ne lève jamais d'exception : regarder `ok`. Hors partie, le résultat est `NOT_PLAYING`.
- Elle peut arriver trop tard : y mettre le numéro de manche, et l'ignorer dans `reduce` s'il ne correspond plus.

Le contexte peut être conservé (rappel réseau, minuteur) : `ctx.settings`, `ctx.status` et `ctx.hostId` sont toujours
à jour. Voir l'[ADR 0005](adr/0005-actions-systeme-des-modules.md).
