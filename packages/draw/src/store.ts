/**
 * Sauvegarde locale d'un dessin dans IndexedDB, une opération à la fois : enregistrer un trait ne
 * coûte pas plus cher à la fin d'un long dessin qu'au début. Si le stockage est indisponible
 * (navigation privée…), tout continue sans sauvegarde.
 */

import { parseJournal, type Op } from "./ops.js";

export interface DrawStore {
  append(doc: string, index: number, op: Op): Promise<void>;
  replace(doc: string, ops: readonly Op[]): Promise<void>;
  /** Dessin sauvegardé (vide s'il n'y en a pas, ou s'il est abîmé). */
  load(doc: string): Promise<Op[]>;
  remove(doc: string): Promise<void>;
  /** Supprime les dessins auxquels on n'a pas touché depuis `maxAgeMs`. */
  prune(maxAgeMs: number): Promise<void>;
}

interface Row {
  doc: string;
  index: number;
  op: Op;
  at: number;
}

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("IndexedDB"));
  });
const result = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB"));
  });
const range = (doc: string) => IDBKeyRange.bound([doc, 0], [doc, Infinity]);

export function createDrawStore(name = "gamecore-draw"): DrawStore {
  let opening: Promise<IDBDatabase> | null = null;
  const open = () =>
    (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("ops", { keyPath: ["doc", "index"] });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("IndexedDB"));
    }));
  const attempt = async <T>(fn: (db: IDBDatabase) => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn(await open());
    } catch {
      return fallback;
    }
  };
  const row = (doc: string, index: number, op: Op): Row => ({ doc, index, op, at: Date.now() });

  return {
    append: (doc, index, op) =>
      attempt((db) => {
        const tx = db.transaction("ops", "readwrite");
        tx.objectStore("ops").put(row(doc, index, op));
        return done(tx);
      }, undefined),
    replace: (doc, ops) =>
      attempt((db) => {
        const tx = db.transaction("ops", "readwrite");
        const store = tx.objectStore("ops");
        store.delete(range(doc));
        ops.forEach((op, i) => store.put(row(doc, i, op)));
        return done(tx);
      }, undefined),
    load: (doc) =>
      attempt(async (db) => {
        const rows = (await result(db.transaction("ops").objectStore("ops").getAll(range(doc)))) as Row[];
        // Une opération manquante rend la suite inutilisable : on s'arrête au premier trou.
        const until = rows.findIndex((r, i) => r.index !== i);
        return parseJournal((until < 0 ? rows : rows.slice(0, until)).map((r) => r.op)) ?? [];
      }, []),
    remove: (doc) =>
      attempt((db) => {
        const tx = db.transaction("ops", "readwrite");
        tx.objectStore("ops").delete(range(doc));
        return done(tx);
      }, undefined),
    prune: (maxAgeMs) =>
      attempt(async (db) => {
        const tx = db.transaction("ops", "readwrite");
        const store = tx.objectStore("ops");
        const latest = new Map<string, number>();
        const request = store.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor) {
            const { doc, at } = cursor.value as Row;
            latest.set(doc, Math.max(latest.get(doc) ?? 0, at));
            cursor.continue();
            return;
          }
          for (const [doc, at] of latest) if (at < Date.now() - maxAgeMs) store.delete(range(doc));
        };
        await done(tx);
      }, undefined),
  };
}
