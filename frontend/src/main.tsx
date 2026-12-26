import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { RootBoundary } from "./components/RootBoundary";
import "./styles/base.css";
import "./styles/home.css";
import "./styles/workspace.css";
import "./styles/transfer.css";

// The webview ships a browser menu (save as / reload / inspect) that does not
// belong in a desktop app. Views with their own context menu still open it on
// top of this; everywhere else right-click simply does nothing.
window.addEventListener("contextmenu", (event) => event.preventDefault());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RootBoundary>
      <App />
    </RootBoundary>
  </StrictMode>
);
