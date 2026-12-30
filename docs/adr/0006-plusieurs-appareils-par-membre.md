# 0006 — Plusieurs appareils pour un même membre

- **Statut** : acceptée (2026-12-30)

## Contexte

Un membre n'avait qu'une connexion : la suivante recevait la place, la précédente `bye: replaced`. C'est le bon
comportement pour un onglet oublié, mais il interdit un usage réel : un streamer qui **diffuse depuis son PC et dessine
sur son iPad**. Ouvrir l'iPad déconnectait le PC.

Contourner le problème par un écran (`watch`) ne suffit pas : un écran ne reçoit que la vue publique et n'agit pas au nom
du joueur. Un second membre non plus : la même personne compterait deux fois.

Accepter une seconde connexion ne suffit pas non plus. Quand un compte vérifié revient avec `join`, le salon lui donne un
**nouveau jeton** qui remplace l'ancien. Le PC resterait connecté, mais ne pourrait plus reprendre sa place après une
coupure.

## Décision

- Un membre a une liste d'**appareils**. Chacun a un nom facultatif déclaré par le client (`device` : « stream »,
  « planche »…), **son propre jeton** et au plus une connexion.
- `maxDevicesPerMember` borne leur nombre. **Par défaut 1**, soit exactement le comportement précédent.
- Un appareil du même nom remplace le précédent (rechargement, onglet en double). Au-delà du maximum, un appareil
  déconnecté cède sa place, à défaut le plus ancien.
- C'est l'identité vérifiée (`authenticate`) qui relie deux appareils au même membre. Un invité ne peut pas en avoir
  deux : aucun code d'appairage n'est ajouté, il finirait affiché à l'antenne.
- Tous les appareils d'un membre reçoivent les mêmes vues et ont les mêmes droits. Le jeu et les modules peuvent les
  distinguer (`Recipient.device`), et chacun connaît les siens (`you.devices`), jamais ceux des autres.
- Partir ou être expulsé vaut pour tous les appareils.

## Conséquences

- Aucune rupture : `device` est facultatif dans `create`, `join` et `resume`, et la version du protocole ne change pas. Un
  client récent qui l'envoie à un serveur plus ancien est en revanche refusé (messages stricts) : mettre le serveur à
  jour d'abord.
- Un membre reste « connecté » tant qu'un de ses appareils l'est.
- Les limites de débit s'appliquent par connexion : deux appareils ont deux quotas.
- « Un seul appareil agit à la fois » n'est pas une règle du salon : un module qui en a besoin la gère, comme `draw` avec
  son stylo.
