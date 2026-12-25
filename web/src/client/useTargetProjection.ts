import { useState } from "react";

import type { Selections } from "../state/agent-config";
import type { TargetInfo } from "../state/protocol";
import { useDaemonState } from "./context";
import { useQuery } from "./useQuery";

export function useTargetProjection(
  target: string,
  configOptions: Selections["configOptions"],
): { projection: TargetInfo | undefined; settled: boolean } {
  const baseline = useDaemonState((state) => state.targets.find(({ id }) => id === target));
  const configurable = baseline !== undefined && Object.keys(configOptions).length > 0;
  const configured = useQuery(
    "target.probe",
    configurable ? { host: "", target, configOptions } : null,
  );
  const [latest, setLatest] = useState(configured);
  if (configured !== null && configured !== latest) {
    setLatest(configured);
  }
  if (!configurable) {
    return { projection: baseline, settled: true };
  }
  return {
    projection: configured ?? (latest?.id === target ? latest : baseline),
    settled: configured !== null,
  };
}
