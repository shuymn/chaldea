import { useEffect, useState } from "react";

import type { QueryResults } from "../state/protocol";
import { useDaemon, useDaemonState } from "./context";

export function useQuery<K extends keyof QueryResults>(
  type: K,
  payload: Record<string, unknown> | null,
): QueryResults[K] | null {
  const daemon = useDaemon();
  const connected = useDaemonState((state) => state.connection === "open");
  const key = payload && JSON.stringify(payload);
  const [result, setResult] = useState<{ key: string; data: QueryResults[K] } | null>(null);

  useEffect(() => {
    if (key === null || !connected) {
      return;
    }
    let current = true;
    daemon.query(type, JSON.parse(key)).then(
      (data) => current && setResult({ key, data }),
      (error: unknown) => current && daemon.report(error),
    );
    return () => {
      current = false;
    };
  }, [daemon, connected, type, key]);

  return result !== null && result.key === key ? result.data : null;
}
