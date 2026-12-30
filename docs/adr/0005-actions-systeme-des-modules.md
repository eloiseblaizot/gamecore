# 0005 — Un module peut proposer une action système

- **Statut** : acceptée (2026-12-30)

## Contexte

Jusqu'ici, « un module ne touche jamais à l'état du jeu » : il lit l'état et envoie des messages. Cette règle garde
les règles du jeu dans `defineGame`, mais elle laisse sans solution un cas courant : une information **comptée hors du
salon** qui doit entrer dans les règles. Exemple : un bot lit les votes de plusieurs chats Twitch, et le jeu a besoin
du total pour désigner le gagnant de la manche.

Les détours possibles sont tous mauvais : faire remonter le total par un client (il pourrait mentir), donner aux
modules l'état en écriture (les règles se dispersent, l'atomicité est perdue), ou mettre chaque vote dans l'état du jeu
(il est recopié à chaque action et diffusé à tout le monde).

## Décision

La règle devient : **un module peut proposer une action système que le jeu a déclarée.**

- `ModuleContext.dispatch(action)` valide l'action avec le schéma `systemActions` du jeu, puis la fait passer par
  `reduce` avec `ctx.actor.kind === "system"`, par le même chemin que les minuteurs (`ctx.schedule`).
- **Sûr par défaut** : un jeu qui ne déclare pas `systemActions` refuse toutes les propositions.
- `dispatch` **ne lève jamais d'exception** et renvoie `{ ok: true }` ou `{ ok: false, error }`. Un module l'appelle
  souvent depuis un rappel réseau, où une exception non rattrapée ferait tomber le processus.
- Les clients ne peuvent toujours pas envoyer d'action système.

Les propriétés `settings`, `status` et `hostId` du contexte deviennent des accesseurs, pour qu'un module qui conserve
son contexte ne lise pas un état périmé.

## Conséquences

- Le jeu garde le dernier mot : il choisit ce qu'il accepte (schéma) et peut refuser (`ctx.reject`).
- L'atomicité et l'ordre des actions sont inchangés : `dispatch` est synchrone.
- Une action système peut désormais venir d'un module et non plus seulement du jeu lui-même : comme un minuteur, elle
  peut arriver trop tard. Elle doit porter de quoi être reconnue comme périmée (numéro de manche, d'étape…).
- Aucune rupture : les modules et les jeux existants fonctionnent sans modification.
