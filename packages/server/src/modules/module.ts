/**
 * Modules serveur : fonctionnalités optionnelles branchées sur chaque salon.
 *
 * Un module déclare les types de messages client qu'il prend en charge (`handles`) et
 * reçoit un contexte limité au salon : il peut lire les membres, envoyer des messages et
 * garder un état propre au salon. Il ne modifie jamais lui-même l'état du jeu : il peut
 * seulement proposer une action SYSTÈME que le jeu a déclarée (`dispatch`, ADR 0005). Les modules
 * fournis : `controllerModule` (manettes) et `chatModule` (discussion). Voir `docs/modules.md`.
 */

import type {
  ClientMessage,
  ClientMessageType,
  GameError,
  IdentityProvider,
  MemberInfo,
  RoomStatus,
  ServerMessage,
  Viewer,
} from "@gamecore/core";
import type { Logger } from "../logger.js";

/** Un destinataire potentiel d'un message (connexion attachée au salon). */
export interface Recipient {
  readonly connectionId: string;
  readonly viewer: Viewer;
  /** Identifiant de membre, `null` pour un écran. */
  readonly memberId: string | null;
  /** Nom de l'appareil (« stream », « planche »…), `null` s'il n'en a pas donné. */
  readonly device: string | null;
}

/** L'auteur d'un message reçu par un module. */
export interface Sender extends Recipient {
  /** Le membre (pseudo, rôle…), `null` pour un écran. */
  readonly member: MemberInfo | null;
}

/** Identité d'un membre chez son fournisseur (compte Discord, Twitch…). */
export interface MemberIdentity {
  readonly provider: IdentityProvider;
  /** Identifiant chez le fournisseur, `null` pour un invité ou un bot. */
  readonly externalId: string | null;
}

/** Issue de `ModuleContext.dispatch` : l'action a été appliquée, ou pourquoi elle ne l'a pas été. */
export type DispatchResult = { readonly ok: true } | { readonly ok: false; readonly error: GameError };

/**
 * Contexte d'un module dans un salon. Un module peut le conserver (rappel réseau, minuteur…) :
 * `settings`, `status` et `hostId` sont lus au moment de l'accès, jamais figés.
 */
export interface ModuleContext {
  readonly code: string;
  /**
   * Identifiant aléatoire et unique du salon (contrairement au code, il n'est jamais
   * réutilisé) : à préférer pour nommer une ressource externe (salle vidéo…).
   */
  readonly roomId: string;
  /** Réglages actuels de la partie (validés par le jeu). */
  readonly settings: unknown;
  readonly status: RoomStatus;
  readonly hostId: string | null;
  readonly logger: Logger;
  now(): number;
  members(): MemberInfo[];
  /**
   * Identité vérifiée d'un membre, pour le relier à une ressource externe (sa chaîne…) ;
   * `null` si ce membre n'est pas dans le salon. ⚠️ Réservé au serveur : l'identifiant
   * externe n'est jamais publié aux autres membres, ne pas le leur envoyer.
   */
  identity(memberId: string): MemberIdentity | null;
  /** Joueurs de la partie en cours (vide hors partie). */
  playerIds(): readonly string[];
  /**
   * État COMPLET du jeu en cours (lecture seule), pour les modules qui en dépendent
   * (ex. chat réservé aux participants d'une manche). Ne jamais le renvoyer tel quel.
   */
  gameState(): unknown;
  /**
   * Propose une action SYSTÈME au jeu (ex. le total d'un vote compté hors du salon). Elle est
   * validée par le schéma `systemActions` du jeu, puis passe par `reduce` avec
   * `ctx.actor.kind === "system"`, comme un minuteur. Un jeu sans `systemActions` refuse tout.
   *
   * Ne lève jamais d'exception (un module l'appelle souvent depuis un rappel réseau) : le
   * résultat dit si l'action a été appliquée. Comme pour un minuteur, l'action peut arriver
   * trop tard : y mettre de quoi l'ignorer (numéro de manche…).
   */
  dispatch(action: unknown): DispatchResult;
  /** Envoie un message à chaque connexion du salon qui satisfait `filter`. */
  send(filter: (recipient: Recipient) => boolean, message: ServerMessage): void;
  /** Envoie un message à une seule connexion. */
  sendTo(connectionId: string, message: ServerMessage): void;
  /** État du module propre à ce salon, créé au premier appel. */
  state<T>(init: () => T): T;
}

export interface ServerModule {
  /** Nom unique, publié aux clients dans `RoomInfo.modules`. */
  readonly name: string;
  /**
   * Types de messages client pris en charge (ex. `["input"]`). Avec `"module"`, le module
   * reçoit les messages `{ t: "module", name: <son nom>, data }`.
   */
  readonly handles?: readonly ClientMessageType[];
  /**
   * Traite un message. La valeur renvoyée est transmise au client dans l'`ack` ;
   * une `GameError` levée lui est renvoyée comme erreur.
   */
  handle?(ctx: ModuleContext, sender: Sender, message: ClientMessage): unknown;
  /** Une connexion vient d'arriver ou de revenir dans le salon (ex. envoyer l'historique). */
  onAttach?(ctx: ModuleContext, recipient: Recipient): void;
  /** Un membre a définitivement quitté le salon. */
  onMemberLeave?(ctx: ModuleContext, memberId: string): void;
  /**
   * L'état du jeu, le statut du salon ou ses réglages ont changé (ex. ouvrir un vote quand la
   * phase commence). Appelé APRÈS la diffusion aux clients, une fois par changement : comparer
   * avec ce que le module a déjà vu (`ctx.state`). On peut y appeler `ctx.dispatch`.
   */
  onGameUpdate?(ctx: ModuleContext): void;
  /**
   * Le salon ferme : libérer les ressources externes (abonnements, minuteurs…). `ctx.send`
   * fonctionne encore, `ctx.dispatch` est refusé.
   */
  onRoomClose?(ctx: ModuleContext): void;
}
