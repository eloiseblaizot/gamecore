# Dessin

Le paquet `@gamecore/draw` fournit une planche à dessin et la retransmet en direct. Un seul code gère la souris, la
tablette graphique, l'iPad au stylet et au doigt.

| Import                  | Contenu                                                                        |
| ----------------------- | ------------------------------------------------------------------------------ |
| `@gamecore/draw`        | Opérations, journal, rendu, protocole en direct (navigateur **et** serveur)    |
| `@gamecore/draw/server` | `drawModule` : relais et journal, à brancher sur `GameServer`                  |
| `@gamecore/draw/client` | `DrawPadEngine`, `LiveViewEngine`, `DrawAuthor`, `DrawFeed`, `createDrawStore` |
| `@gamecore/draw/react`  | `<DrawPad>`, `<LiveDrawing>`, `useDrawTools`                                   |

Exemple complet : [`examples/draw-board`](../examples/draw-board).

## Un dessin est un journal

Un dessin est la suite des opérations qui l'ont produit (trait, tout effacer, annuler, rétablir), pas une image. La même
suite sert au direct, au second écran, à l'annulation, au time-lapse et au rendu sur le serveur.

- Les coordonnées sont entières, dans le repère du document (`DOC_4_3` : 1600 × 1200), quel que soit l'affichage.
- Un point est un triplet `x, y, pression` (0 à 255), dans une suite plate.
- Le journal ne fait que **s'allonger**. Deux copies de même longueur sont identiques, et la plus longue est la plus
  récente : c'est ce qui rend la synchronisation simple.
- On peut annuler 100 opérations. Au-delà, un trait est définitif : annuler ne rejoue donc jamais tout le dessin.
- Une couleur est une valeur (`#e5342b`) ou un **numéro de pastille**. Avec un numéro, le navigateur dessine sans
  connaître la vraie couleur, que le serveur révèle plus tard (`setColors`).

**Ajouter un outil** : un schéma dans `ops.ts`, sa peinture dans `render.ts`. Le journal, le relais et la sauvegarde n'ont
pas à le connaître.

⚠️ L'anticrénelage varie légèrement d'un navigateur à l'autre. Si l'image exacte compte (vote, galerie), c'est le PNG
exporté par l'auteur (`pad.toPng()`) qui fait foi.

## Brancher le serveur

```ts
import { parseJournal } from "@gamecore/draw";
import { drawModule } from "@gamecore/draw/server";

const draw = drawModule({
  canDraw: (ctx, sender, doc) => doc === `${round(ctx)}:${sender.memberId}`,
  canSee: (ctx, recipient, doc) => previewsAllowed(ctx, recipient, doc),
  accept: (ctx, doc, op) => op.t !== "stroke" || isAllowedColor(ctx, op.color), // facultatif
});
const server = new GameServer({ game, modules: [draw] });
```

Le jeu décide qui dessine et qui regarde : **rien n'est envoyé** à ceux qui n'ont pas le droit de voir.

Le journal complet ne tient pas dans un message gamecore (16 Kio). Il passe par deux routes HTTP à écrire dans le jeu :

```ts
// GET : quelqu'un arrive en cours de route. Vérifier d'abord qu'il a le droit de voir ce dessin.
draw.read(roomId, doc)?.log;
// PUT : l'auteur revient d'une coupure. Vérifier d'abord que c'est bien lui.
const ops = parseJournal(body); // null si invalide ou démesuré
if (!ops || !draw.replace(roomId, doc, ops)) return reply.code(400);
```

Un dessin n'entre **jamais** dans l'état du jeu, qui est recopié à chaque action : y mettre seulement son identifiant.

## Dessiner

```tsx
const pad = useRef<DrawPadEngine>(null);
const [tools, setTools] = useDrawTools(DEFAULT_TOOLS, pad); // B, E, [ ], Ctrl/Cmd+Z, Ctrl/Cmd+Maj+Z

<DrawPad
  ref={pad}
  size={DOC_4_3}
  tools={tools}
  onLive={(m) => author.push(m)}
  onOp={(op, i) => store.append(doc, i, op)}
/>;

const author = new DrawAuthor({ client, doc, pad: pad.current, loadJournal, saveJournal, onPen });
await author.take(); // prend le stylo sur cet appareil
```

La barre d'outils reste au jeu. Le trait ne passe jamais par un rendu React.

| Geste ou appareil            | Effet                                                                       |
| ---------------------------- | --------------------------------------------------------------------------- |
| Souris                       | Dessine, épaisseur constante ; molette et espace + glisser pour se déplacer |
| Stylet                       | Pression sur la taille, l'opacité ou les deux ; bouton gomme reconnu        |
| Doigt                        | Dessine **tant qu'aucun stylet n'a été vu**, ensuite déplace la toile       |
| Pincer                       | Zoomer et pivoter                                                           |
| Appui à deux, à trois doigts | Annuler, rétablir                                                           |

`onPointer` donne le type d'appareil, la pression, et si celle-ci varie vraiment (`pressureWorks`) : de quoi faire une page
« Tester mon stylet ». Sous Windows, une pression fixe vient souvent de l'option « Windows Ink » du pilote.

## Suivre en direct

```tsx
const feed = new DrawFeed(client, loadJournal);
<LiveDrawing feed={feed} doc={doc} size={DOC_4_3} scale={0.25} />;
```

- Les traits partent par lots, 12 fois par seconde au plus, et leur affichage est étalé sur la durée d'un lot.
- S'il manque un morceau (coupure, arrivée en cours de route), le dessin est rechargé en entier.
- Une vignette hors de l'écran ne consomme aucun rendu.

## Changer d'appareil, survivre à une coupure

Une seule connexion tient le **stylo** d'un dessin. `author.take()` le prend et met les deux journaux d'accord ; l'autre
appareil du même membre reçoit `draw:pen` et se bloque (`onPen(false)`). Le trait en cours est gardé.

Hors ligne, on continue à dessiner : tout est renvoyé à la reconnexion. `createDrawStore()` garde aussi le dessin dans
IndexedDB, trait par trait, pour survivre à un rechargement.

## Limites

| Limite                       | Valeur  | Option             |
| ---------------------------- | ------- | ------------------ |
| Opérations par dessin        | 20 000  | `limits.maxOps`    |
| Points par dessin            | 600 000 | `limits.maxPoints` |
| Dessins en mémoire par salon | 64      | `maxDocs`          |
| Annulations                  | 100     | `UNDO_LIMIT`       |

## Tests

Unitaires et intégration dans [`packages/draw/src`](../packages/draw/src). Les pixels, la pression, les gestes et le rejet de
la paume se vérifient dans un vrai navigateur ([`e2e/draw-board.spec.ts`](../e2e/draw-board.spec.ts)). Chromium **simule** le
tactile et le stylet : un essai sur un vrai iPad et une vraie tablette reste indispensable.
