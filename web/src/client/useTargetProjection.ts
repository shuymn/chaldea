import { useEffect, useMemo } from "react";

import { hasProjection, type Selections } from "../state/agent-config";
import type { TargetInfo } from "../state/protocol";
import { enabledTargets, targetInfo, targetKey } from "../state/reducer";
import { useDaemon, useDaemonState } from "./context";
import { useQueryStatus } from "./useQuery";

export type TargetProjection = {
  projection: TargetInfo | undefined;
  settled: boolean;
  loading: boolean;
};

export function useEnabledTargets(host: string): readonly string[] {
  const targetCatalog = useDaemonState((state) => state.targetCatalog);
  return useMemo(() => enabledTargets({ targetCatalog }, host), [targetCatalog, host]);
}

export function useTargetProjection(
  host: string,
  target: string,
  configOptions: Selections["configOptions"],
): TargetProjection {
  const daemon = useDaemon();
  const connected = useDaemonState((state) => state.connection === "open");
  const offered = useEnabledTargets(host).includes(target);
  const baseline = useDaemonState((state) => targetInfo(state, host, target));
  const probing = useDaemonState((state) => state.probing.includes(targetKey(host, target)));
  const missing = connected && offered && !hasProjection(baseline);
  useEffect(() => {
    if (missing) {
      void daemon.probe(host, target);
    }
  }, [daemon, missing, host, target]);

  const configurable = offered && Object.keys(configOptions).length > 0;
  const {
    data: configured,
    latest,
    pending,
  } = useQueryStatus("target.probe", configurable ? { host, target, configOptions } : null, {
    revision: baseline,
  });
  if (!configurable) {
    return { projection: baseline, settled: hasProjection(baseline), loading: probing };
  }
  const current = latest?.id === target && latest.host === host ? latest : baseline;
  return {
    projection: configured ?? current,
    settled: configured !== null,
    loading: pending || probing,
  };
}
