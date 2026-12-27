import type { DaemonClient } from "../client/daemon";
import { attentionCount, newAlerts, type Attention } from "../state/attention";
import type { SessionMap } from "../state/sessions";
import { onHostEvent } from "./bridge";
import { trackChromeRegions } from "./chrome-regions";
import type { WorkspaceController } from "./workspace";

export function trackAttention(
  daemon: Pick<DaemonClient, "getState" | "subscribe">,
  report: (attention: Attention) => void,
): () => void {
  let known: SessionMap | undefined;
  let reported: number | undefined;
  const sync = () => {
    const state = daemon.getState();
    if (!state.bootstrapped || state.sessions === known) {
      return;
    }
    const alerts = known ? newAlerts(known, state) : [];
    const count = attentionCount(state.sessions);
    known = state.sessions;
    for (const alert of alerts) {
      report({ count, alert });
    }
    if (alerts.length === 0 && count !== reported) {
      report({ count });
    }
    reported = count;
  };
  sync();
  return daemon.subscribe(sync);
}

export function trackMenuState(
  workspace: Pick<WorkspaceController, "canCloseTab" | "subscribe"> & {
    daemon: Pick<DaemonClient, "subscribe">;
  },
): () => void {
  const { host } = window;
  if (!host?.setMenuState) {
    return () => {};
  }
  let reported: boolean | undefined;
  const sync = () => {
    const canCloseTab = workspace.canCloseTab();
    if (canCloseTab !== reported) {
      reported = canCloseTab;
      host.setMenuState?.({ canCloseTab });
    }
  };
  sync();
  const stops = [workspace.subscribe(sync), workspace.daemon.subscribe(sync)];
  return () => {
    for (const stop of stops) {
      stop();
    }
  };
}

export function connectNativeShell(daemon: DaemonClient): void {
  const { host } = window;
  onHostEvent("wake", daemon.resync);
  if (host?.updateChromeRegions) {
    trackChromeRegions((regions) => host.updateChromeRegions?.(regions));
  }
  if (host?.reportAttention) {
    trackAttention(daemon, (attention) => host.reportAttention?.(attention));
  }
}
