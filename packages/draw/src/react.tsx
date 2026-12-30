/**
 * Dessin en React.
 *
 * Les composants ne font que poser un moteur (`DrawPadEngine`, `LiveViewEngine`) dans la page : le
 * trait ne passe jamais par un rendu React. La barre d'outils reste au jeu, qui a son propre style.
 */

import { useEffect, useRef, useState, type CSSProperties, type Ref } from "react";
import type { ColorResolver } from "./color.js";
import type { DocSize } from "./ops.js";
import { DrawPadEngine, isTyping, type PadOptions, type PadTools } from "./pad.js";
import type { DrawFeed } from "./sync.js";
import { LiveViewEngine } from "./viewer.js";

export interface DrawPadProps extends Omit<PadOptions, "tools"> {
  tools: PadTools;
  disabled?: boolean;
  /** Reçoit le moteur (annuler, exporter…), puis `null` au démontage. */
  ref?: Ref<DrawPadEngine>;
  className?: string;
  style?: CSSProperties;
  label?: string;
}

/**
 * Planche à dessin. `size`, `journal` et `margin` ne sont lus qu'au montage : changer de dessin
 * demande une nouvelle `key`.
 */
export function DrawPad(props: DrawPadProps) {
  const { tools, disabled = false, resolveColor, className, style, label = "Zone de dessin", ref } = props;
  const host = useRef<HTMLDivElement>(null);
  const engine = useRef<DrawPadEngine | null>(null);
  // Toujours les dernières fonctions reçues, sans recréer le moteur.
  const latest = useRef(props);
  useEffect(() => {
    latest.current = props;
  });

  useEffect(() => {
    const p = latest.current;
    const pad = new DrawPadEngine(host.current!, {
      size: p.size,
      journal: p.journal,
      margin: p.margin,
      tools: p.tools,
      resolveColor: p.resolveColor,
      onOp: (op, index) => latest.current.onOp?.(op, index),
      onLive: (m) => latest.current.onLive?.(m),
      onChange: () => latest.current.onChange?.(),
      onPointer: (info) => latest.current.onPointer?.(info),
    });
    engine.current = pad;
    if (typeof ref === "function") ref(pad);
    else if (ref) ref.current = pad;
    return () => {
      engine.current = null;
      if (typeof ref === "function") ref(null);
      else if (ref) ref.current = null;
      pad.destroy();
    };
    // Le moteur vit aussi longtemps que le composant.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => engine.current?.setTools(tools), [tools]);
  useEffect(() => engine.current?.setDisabled(disabled), [disabled]);
  const firstColors = useRef(resolveColor);
  useEffect(() => {
    if (resolveColor === firstColors.current) return;
    firstColors.current = resolveColor;
    if (resolveColor) engine.current?.setColors(resolveColor);
  }, [resolveColor]);

  return <div ref={host} role="img" aria-label={label} className={className} style={style} />;
}

export interface LiveDrawingProps {
  feed: DrawFeed;
  doc: string;
  size: DocSize;
  /** Pixels par unité du document (0,25 par défaut : une vignette). */
  scale?: number;
  resolveColor?: ColorResolver;
  className?: string;
  style?: CSSProperties;
  label?: string;
}

/** Dessin suivi en direct. Le rendu est suspendu quand il n'est pas visible à l'écran. */
export function LiveDrawing({
  feed,
  doc,
  size,
  scale = 0.25,
  resolveColor,
  className,
  style,
  label = "Dessin en direct",
}: LiveDrawingProps) {
  const host = useRef<HTMLDivElement>(null);
  const { width, height } = size;
  useEffect(() => {
    const view = new LiveViewEngine(host.current!, { size: { width, height }, scale, resolveColor });
    const stop = feed.watch(doc, view);
    const observer = new IntersectionObserver((entries) => {
      view.setVisible(entries.at(-1)!.isIntersecting);
    });
    observer.observe(host.current!);
    return () => {
      observer.disconnect();
      stop();
      view.destroy();
    };
  }, [feed, doc, width, height, scale, resolveColor]);
  return <div ref={host} role="img" aria-label={label} className={className} style={style} />;
}

const SIZE_STEP = 1.2;

/** Outils et raccourcis : `B` pinceau, `E` gomme, `[` `]` taille, Ctrl/Cmd+Z annuler, +Maj rétablir. */
export function useDrawTools(
  initial: PadTools | (() => PadTools),
  engine: { readonly current: DrawPadEngine | null },
  options: { shortcuts?: boolean } = {},
): [PadTools, (patch: Partial<PadTools>) => void] {
  const [tools, setTools] = useState(initial);
  const shortcuts = options.shortcuts ?? true;
  useEffect(() => {
    if (!shortcuts) return;
    const resize = (factor: number) =>
      setTools((t) => {
        const key = t.tool === "eraser" ? "eraserSize" : "size";
        const next = Math.round(t[key] * factor);
        // Au moins un cran : 1 × 1,2 s'arrondit à 1.
        const step = next === t[key] ? t[key] + Math.sign(factor - 1) : next;
        return { ...t, [key]: Math.min(200, Math.max(1, step)) };
      });
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target)) return;
      const key = e.key.toLowerCase();
      // Avant tout test de Ctrl ou Alt : sur un clavier français, [ et ] se tapent avec AltGr, que
      // Windows annonce comme Ctrl + Alt. Les touches physiques des claviers QWERTY marchent aussi.
      if (key === "[" || (!e.ctrlKey && !e.metaKey && e.code === "BracketLeft")) return resize(1 / SIZE_STEP);
      if (key === "]" || (!e.ctrlKey && !e.metaKey && e.code === "BracketRight")) return resize(SIZE_STEP);
      if (e.altKey) return;
      if (e.ctrlKey || e.metaKey) {
        if (key !== "z") return;
        e.preventDefault();
        if (e.shiftKey) engine.current?.redo();
        else engine.current?.undo();
        return;
      }
      if (key === "b") setTools((t) => ({ ...t, tool: "brush" }));
      else if (key === "e") setTools((t) => ({ ...t, tool: "eraser" }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shortcuts, engine]);
  return [tools, (patch) => setTools((t) => ({ ...t, ...patch }))];
}
