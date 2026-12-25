import { useEffect, useState } from "react";

import { fetchHealth } from "./health";

type Connection = "connecting" | "connected" | "disconnected";

const connectionLabels: Record<Connection, string> = {
  connecting: "接続中",
  connected: "接続済み",
  disconnected: "接続できません",
};

export function App() {
  const [connection, setConnection] = useState<Connection>("connecting");

  useEffect(() => {
    const controller = new AbortController();
    fetchHealth(controller.signal).then(
      (healthy) => setConnection(healthy ? "connected" : "disconnected"),
      () => {
        if (!controller.signal.aborted) {
          setConnection("disconnected");
        }
      },
    );
    return () => controller.abort();
  }, []);

  return (
    <main className="shell">
      <h1 className="shell-title">Chaldea</h1>
      <p className="shell-status" role="status" data-connection={connection}>
        {connectionLabels[connection]}
      </p>
    </main>
  );
}
