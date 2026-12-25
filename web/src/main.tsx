import { Tooltip } from "@base-ui/react/tooltip";
import { MarkdownEnginesProvider } from "@earendil-works/elanor-markdown/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { DaemonContext } from "./client/context";
import { DaemonClient } from "./client/daemon";
import { ChatPane } from "./components/ChatPane";
import { registerPane } from "./host/panes";
import "./styles/index.css";
import { createHighlighterEngine } from "./workers/highlighter";

const root = document.getElementById("root");
if (!root) {
  throw new Error("missing #root");
}

registerPane("chat", {
  title: ({ sessionId }) => (sessionId === null ? "New session" : "Chat"),
  Component: ChatPane,
});

const daemon = new DaemonClient();
daemon.start();
const engines = { highlighter: createHighlighterEngine() };

createRoot(root).render(
  <StrictMode>
    <DaemonContext value={daemon}>
      <MarkdownEnginesProvider engines={engines}>
        <Tooltip.Provider>
          <App />
        </Tooltip.Provider>
      </MarkdownEnginesProvider>
    </DaemonContext>
  </StrictMode>,
);
