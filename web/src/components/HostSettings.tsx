import { Popover } from "@base-ui/react/popover";
import { ChevronRight, Laptop, Plus, QrCode, Server } from "lucide-react";
import { useState, type FormEvent, type ReactElement, type ReactNode } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useQuery } from "../client/useQuery";
import { useImeGuard } from "../input/useImeGuard";
import { unusedHostId } from "../state/hosts";
import type { Host } from "../state/protocol";

type HostFields = Pick<Host, "name" | "address" | "scratchDir">;

const emptyFields: HostFields = { name: "", address: "", scratchDir: "" };
const everything = {};

function SettingsPopover(props: {
  label: string;
  trigger: ReactElement;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Popover.Root open={props.open} onOpenChange={props.onOpenChange}>
      <Popover.Trigger render={props.trigger} />
      <Popover.Portal>
        <Popover.Positioner className="floating" align="end" sideOffset={4}>
          <Popover.Popup className="popover settings-popover" aria-label={props.label}>
            {props.children}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Field(props: {
  label: string;
  value: string;
  placeholder: string;
  code?: boolean;
  required?: boolean;
  onChange: (value: string) => void;
}) {
  const ime = useImeGuard();
  return (
    <label className="settings-field">
      <span className="settings-field-label">{props.label}</span>
      <input
        className="settings-field-input"
        data-code={props.code || undefined}
        placeholder={props.placeholder}
        required={props.required}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        onCompositionEnd={ime.onCompositionEnd}
        onKeyDown={ime.onKeyDown}
      />
    </label>
  );
}

function HostForm({ host, onDone }: { host?: Host; onDone: () => void }) {
  const daemon = useDaemon();
  const hosts = useDaemonState((state) => state.hosts);
  const [fields, setFields] = useState<HostFields>(host ?? emptyFields);
  const change = (changes: Partial<HostFields>) => setFields({ ...fields, ...changes });
  const apply = async (type: "host.save" | "host.remove", payload: unknown) => {
    if (await daemon.attempt(type, payload)) {
      onDone();
    }
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    void apply("host.save", {
      id: host?.id ?? unusedHostId(fields.name, hosts),
      name: fields.name.trim(),
      address: fields.address.trim(),
      scratchDir: fields.scratchDir.trim(),
    });
  };
  return (
    <form className="settings-form" onSubmit={save}>
      <Field
        label="Name"
        placeholder="build-server"
        required
        value={fields.name}
        onChange={(name) => change({ name })}
      />
      <Field
        label="SSH address"
        placeholder="user@example.com"
        code
        required
        value={fields.address}
        onChange={(address) => change({ address })}
      />
      <Field
        label="Scratch directory"
        placeholder=".chaldea/scratch"
        code
        value={fields.scratchDir}
        onChange={(scratchDir) => change({ scratchDir })}
      />
      <div className="settings-form-actions">
        {host && (
          <button
            type="button"
            className="button"
            data-variant="tertiary"
            data-negative
            onClick={() => void apply("host.remove", { id: host.id })}
          >
            Remove
          </button>
        )}
        <button type="submit" className="button" data-variant="primary">
          {host ? "Save" : "Add host"}
        </button>
      </div>
    </form>
  );
}

export function AddHost() {
  const [open, setOpen] = useState(false);
  return (
    <SettingsPopover
      label="Add host"
      open={open}
      onOpenChange={setOpen}
      trigger={
        <button type="button" className="ghost-trigger settings-action">
          <Plus size={14} aria-hidden />
          Add
        </button>
      }
    >
      <HostForm onDone={() => setOpen(false)} />
    </SettingsPopover>
  );
}

export function EditHost({ host }: { host: Host }) {
  const [open, setOpen] = useState(false);
  return (
    <SettingsPopover
      label={`Edit ${host.name}`}
      open={open}
      onOpenChange={setOpen}
      trigger={
        <button type="button" className="settings-row settings-host">
          <span className="settings-label">
            <Server size={14} aria-hidden />
            {host.name}
          </span>
          <span className="settings-value truncate">{host.address}</span>
          <ChevronRight size={12} aria-hidden />
        </button>
      }
    >
      <HostForm host={host} onDone={() => setOpen(false)} />
    </SettingsPopover>
  );
}

export function LocalHostRow({ host }: { host: Host }) {
  return (
    <div className="settings-row">
      <span className="settings-label">
        <Laptop size={14} aria-hidden />
        {host.name}
      </span>
      <span className="settings-note">This Mac</span>
    </div>
  );
}

function PairingDetails() {
  const pairing = useQuery("pairing.info", everything);
  if (!pairing) {
    return <p className="menu-empty">Loading…</p>;
  }
  const { hostName, listenUrl, deviceTokenConfigured } = pairing;
  return (
    <dl className="pairing">
      <dt className="pairing-term">Host</dt>
      <dd className="pairing-value">{hostName}</dd>
      <dt className="pairing-term">Endpoint</dt>
      <dd className="pairing-value" data-code>
        {listenUrl}
      </dd>
      <dt className="pairing-term">Device token</dt>
      <dd className="pairing-value">{deviceTokenConfigured ? "Configured" : "Not configured"}</dd>
    </dl>
  );
}

export function PairMobile() {
  const [open, setOpen] = useState(false);
  return (
    <SettingsPopover
      label="Pair mobile"
      open={open}
      onOpenChange={setOpen}
      trigger={
        <button type="button" className="ghost-trigger settings-action">
          <QrCode size={14} aria-hidden />
          Pair mobile
        </button>
      }
    >
      <PairingDetails />
    </SettingsPopover>
  );
}
