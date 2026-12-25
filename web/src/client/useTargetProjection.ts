import { useEffect, useState } from "react";

import { hasProjection, type Selections } from "../state/agent-config";
import type { TargetInfo } from "../state/protocol";
import { useDaemon, useDaemonState } from "./context";
import { useQueryStatus } from "./useQuery";

export type TargetProjection = {
  projection: TargetInfo | undefined;
  settled: boolean;
  loading: boolean;
};

export function useTargetProjection(
  target: string,
  configOptions: Selections["configOptions"],
): TargetProjection {
  const daemon = useDaemon();
  const connected = useDaemonState((state) => state.connection === "open");
  const baseline = useDaemonState((state) => state.targets.find(({ id }) => id === target));
  const probing = useDaemonState((state) => state.probing.includes(target));
  const missing = connected && baseline !== undefined && !hasProjection(baseline);
  useEffect(() => {
    if (missing) {
      void daemon.probe(target);
    }
  }, [daemon, missing, target]);

  const configurable = baseline !== undefined && Object.keys(configOptions).length > 0;
  const { data: configured, pending } = useQueryStatus(
    "target.probe",
    configurable ? { host: "", target, configOptions } : null,
    baseline,
  );
  const [latest, setLatest] = useState(configured);
  if (configured !== null && configured !== latest) {
    setLatest(configured);
  }
  if (!configurable) {
    return { projection: baseline, settled: hasProjection(baseline), loading: probing };
  }
  return {
    projection: configured ?? (latest?.id === target ? latest : baseline),
    settled: configured !== null,
    loading: pending || probing,
  };
}
