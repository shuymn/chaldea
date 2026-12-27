import { ChevronRight, Monitor, Unplug } from "lucide-react";
import type { ReactNode } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useQuery } from "../client/useQuery";
import { choiceName } from "../state/agent-config";
import {
  AgentSheet,
  usePermission,
  type AgentTriggerProps,
  type DefaultPermissionProps,
} from "./AgentConfig";
import { HarnessGlyph } from "./HarnessGlyph";
import { useHostAgent } from "./HostPage";
import {
  enterWhileRunningPreference,
  useDefaultHost,
  useEnterWhileRunning,
  useHostSelections,
  type EnterWhileRunning,
} from "./preferences";
import { ScrollPane } from "./ScrollPane";
import { SelectSheet } from "./Sheet";

const nothing = {};
const revokeTimeout = 3000;
const busyChoices: { value: EnterWhileRunning; name: string }[] = [
  { value: "steer", name: "Steer" },
  { value: "queue", name: "Queue" },
];

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="card-group" aria-label={title}>
      <h2 className="card-title">{title}</h2>
      <div className="card">{children}</div>
    </section>
  );
}

function ChoiceRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <>
      <span className="card-label">{label}</span>
      <span className="card-value">{value}</span>
      <ChevronRight size={12} className="chevron" aria-hidden />
    </>
  );
}

function PairedDesktop() {
  const daemon = useDaemon();
  const connection = useDaemonState((state) => state.connection);
  const info = useQuery("pairing.info", nothing);
  const connected = connection === "open";
  const disconnect = async () => {
    const { host } = window;
    const revoked = daemon.command("pairing.revoke", {});
    if (host?.disconnect) {
      const expired = new Promise((resolve) => setTimeout(resolve, revokeTimeout));
      await Promise.race([revoked, expired]).catch(() => {});
      host.disconnect();
    } else {
      await revoked.catch((error: unknown) => daemon.report(error));
    }
  };
  return (
    <Card title="Paired Desktop">
      <div className="card-row" data-size="large">
        <Monitor size={16} aria-hidden />
        <div className="card-host">
          <span className="truncate">{window.host?.pairedHost ?? info?.hostName ?? "…"}</span>
          <span className="card-detail" role="status">
            {connected ? "Connected" : "Reconnecting…"}
          </span>
        </div>
        <span className="card-dot" data-connected={connected || undefined} aria-hidden />
      </div>
      <button
        type="button"
        className="card-row"
        data-negative
        data-click-guard
        onClick={() => void disconnect()}
      >
        <Unplug size={16} aria-hidden />
        <span className="card-label">Disconnect</span>
      </button>
    </Card>
  );
}

function DefaultPermissionRow(props: DefaultPermissionProps) {
  const { column, choose } = usePermission(props);
  return (
    <SelectSheet
      label="Default permission"
      choices={column?.choices ?? []}
      value={column?.current ?? ""}
      onChange={choose}
      trigger={
        <button type="button" className="card-row" disabled={column === undefined}>
          <ChoiceRow label="Default permission" value={choiceName(column) || "—"} />
        </button>
      }
    />
  );
}

function DefaultModel({ target, model, effort }: AgentTriggerProps) {
  return (
    <ChoiceRow
      label="Default model"
      value={
        <>
          {target !== "" && <HarnessGlyph target={target} />}
          <span className="truncate">
            {[model || target, effort].filter(Boolean).join(" · ") || "No agent"}
          </span>
        </>
      }
    />
  );
}

function General() {
  const daemon = useDaemon();
  const host = useDefaultHost();
  const { agent, save } = useHostAgent(host);
  const defaultsOf = useHostSelections(host);
  const whenBusy = useEnterWhileRunning();
  return (
    <Card title="General">
      <AgentSheet
        className="card-row"
        scope={{ kind: "draft", host, ...agent, defaultsOf, onChange: save }}
        Trigger={DefaultModel}
      />
      <DefaultPermissionRow host={host} agent={agent} onChange={save} />
      <SelectSheet
        label="When busy"
        choices={busyChoices}
        value={whenBusy}
        onChange={(value) => daemon.savePreference(enterWhileRunningPreference, value)}
        trigger={
          <button type="button" className="card-row">
            <ChoiceRow
              label="When busy"
              value={busyChoices.find(({ value }) => value === whenBusy)?.name}
            />
          </button>
        }
      />
    </Card>
  );
}

export function MobileSettings() {
  return (
    <section className="settings-cards" aria-label="Settings">
      <ScrollPane>
        <div className="cards">
          <PairedDesktop />
          <General />
        </div>
      </ScrollPane>
    </section>
  );
}
