import { createRoot } from "react-dom/client";
import { App, loadSaved } from "./App.js";
import { openRoom } from "./room.js";
import "./styles.css";

const [room, saved] = await Promise.all([openRoom(), loadSaved()]);
createRoot(document.getElementById("root")!).render(<App room={room} saved={saved} />);
