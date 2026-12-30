import { DOC_4_3, Journal, type LiveMessage } from "@gamecore/draw";
import {
  createDrawStore,
  DEFAULT_TOOLS,
  DrawAuthor,
  type DrawPadEngine,
  type PointerInfo,
} from "@gamecore/draw/client";
import { DrawPad, LiveDrawing, useDrawTools } from "@gamecore/draw/react";
import { useEffect, useRef, useState } from "react";
import { DOC, type openRoom } from "./room.js";

const COLORS = { Noir: "#1b1b22", Rouge: "#e5342b", Bleu: "#1f6fff", Vert: "#2fae4e" };
const store = createDrawStore("draw-board");

type Room = Awaited<ReturnType<typeof openRoom>>;

export function App({ room, saved }: { room: Room; saved: Journal }) {
  const pad = useRef<DrawPadEngine>(null);
  const author = useRef<DrawAuthor | null>(null);
  const [tools, setTools] = useDrawTools(DEFAULT_TOOLS, pad);
  const [, refresh] = useState(0);
  const [pointer, setPointer] = useState<PointerInfo | null>(null);

  useEffect(() => {
    const { author: client, loadJournal, saveJournal } = room;
    const a = new DrawAuthor({ client, doc: DOC, pad: pad.current!, loadJournal, saveJournal });
    author.current = a;
    void a.take();
    // Accès pour les tests de bout en bout.
    Object.assign(window, { pad: pad.current });
    return () => a.close();
  }, [room]);

  const tool = (name: "brush" | "eraser", label: string) => (
    <button type="button" aria-pressed={tools.tool === name} onClick={() => setTools({ tool: name })}>
      {label}
    </button>
  );
  return (
    <main>
      <section className="board">
        <DrawPad
          ref={pad}
          className="pad"
          size={DOC_4_3}
          margin={16}
          journal={saved}
          tools={tools}
          onLive={(m: LiveMessage) => author.current?.push(m)}
          onOp={(op, index) => void store.append(DOC, index, op)}
          onChange={() => refresh((n) => n + 1)}
          onPointer={setPointer}
        />
        <div className="bar">
          {tool("brush", "Pinceau")}
          {tool("eraser", "Gomme")}
          {Object.entries(COLORS).map(([name, color]) => (
            <button
              key={name}
              type="button"
              aria-label={name}
              aria-pressed={tools.color === color}
              style={{ background: color }}
              onClick={() => setTools({ tool: "brush", color })}
            />
          ))}
          <label>
            Taille{" "}
            <input
              type="range"
              min={1}
              max={200}
              value={tools.size}
              onChange={(e) => setTools({ size: Number(e.target.value) })}
            />
          </label>
          <label>
            Opacité{" "}
            <input
              type="range"
              min={1}
              max={100}
              value={tools.opacity}
              onChange={(e) => setTools({ opacity: Number(e.target.value) })}
            />
          </label>
          <button type="button" onClick={() => pad.current?.undo()}>
            Annuler
          </button>
          <button type="button" onClick={() => pad.current?.redo()}>
            Rétablir
          </button>
          <button type="button" onClick={() => pad.current?.clear()}>
            Tout effacer
          </button>
          <button type="button" onClick={() => pad.current?.fit()}>
            Toute la toile
          </button>
          <output>{pointer ? `${pointer.type} ${Math.round(pointer.pressure * 100)} %` : "—"}</output>
        </div>
      </section>
      <aside>
        <h2>En direct</h2>
        <LiveDrawing feed={room.feed} doc={DOC} size={DOC_4_3} scale={1} />
      </aside>
    </main>
  );
}

export const loadSaved = async () => new Journal(await store.load(DOC));
