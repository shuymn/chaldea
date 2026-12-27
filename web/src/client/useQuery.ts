import { useEffect, useState } from "react";

import type { QueryResults } from "../state/protocol";
import { useDaemon, useDaemonState } from "./context";
import { messageOf } from "./daemon";

export type QueryStatus<T> = {
  data: T | null;
  latest: T | null;
  error: string | null;
  pending: boolean;
};

type Answer<T> = { key: string; revision: unknown; data: T | null; error: string | null };

export function useQueryStatus<K extends keyof QueryResults>(
  type: K,
  payload: Record<string, unknown> | null,
  { revision, report = true }: { revision?: unknown; report?: boolean } = {},
): QueryStatus<QueryResults[K]> {
  const daemon = useDaemon();
  const connected = useDaemonState((state) => state.connection === "open");
  const key = payload && JSON.stringify(payload);
  const [result, setResult] = useState<Answer<QueryResults[K]> | null>(null);

  useEffect(() => {
    if (key === null || !connected) {
      return;
    }
    let current = true;
    daemon.query(type, JSON.parse(key)).then(
      (data) => current && setResult({ key, revision, data, error: null }),
      (error: unknown) => {
        if (current) {
          setResult((previous) => ({
            key,
            revision,
            data: previous?.key === key ? previous.data : null,
            error: messageOf(error),
          }));
          if (report) {
            daemon.report(error);
          }
        }
      },
    );
    return () => {
      current = false;
    };
  }, [daemon, connected, type, key, revision, report]);

  const answered = result !== null && result.key === key;
  return {
    data: answered ? result.data : null,
    latest: result?.data ?? null,
    error: answered ? result.error : null,
    pending: key !== null && !(answered && result.revision === revision),
  };
}

export function useQuery<K extends keyof QueryResults>(
  type: K,
  payload: Record<string, unknown> | null,
): QueryResults[K] | null {
  return useQueryStatus(type, payload).data;
}
