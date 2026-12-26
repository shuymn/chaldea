import { Popover } from "@base-ui/react/popover";
import { Plus, QrCode } from "lucide-react";
import { useState, type FormEvent, type ReactElement, type ReactNode } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { messageOf } from "../client/daemon";
import { useQuery } from "../client/useQuery";
import { useImeGuard } from "../input/useImeGuard";
import { unusedHostId } from "../state/hosts";
const emptyFields = { name: "", address: "" };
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
        autoComplete="off"
        data-1p-ignore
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

export function AddHost({ onAdded }: { onAdded: (id: string) => void }) {
  const daemon = useDaemon();
  const hosts = useDaemonState((state) => state.hosts);
  const [open, setOpen] = useState(false);
  const [fields, setFields] = useState(emptyFields);
  const [error, setError] = useState<string | null>(null);
  const add = async (event: FormEvent) => {
    event.preventDefault();
    const id = unusedHostId(fields.name, hosts);
    const host = { id, name: fields.name.trim(), address: fields.address.trim() };
    setError(null);
    try {
      await daemon.command("host.save", host);
      setOpen(false);
      setFields(emptyFields);
      onAdded(id);
    } catch (failure) {
      setError(messageOf(failure));
    }
  };
  return (
    <SettingsPopover
      label="Add host"
      open={open}
      onOpenChange={setOpen}
      trigger={
        <button type="button" className="icon-button" aria-label="Add host">
          <Plus size={14} aria-hidden />
        </button>
      }
    >
      <form autoComplete="off" className="settings-form" onSubmit={(event) => void add(event)}>
        <Field
          label="Name"
          placeholder="build-server"
          required
          value={fields.name}
          onChange={(name) => setFields({ ...fields, name })}
        />
        <Field
          label="SSH address"
          placeholder="user@example.com"
          code
          required
          value={fields.address}
          onChange={(address) => setFields({ ...fields, address })}
        />
        {error !== null && (
          <p className="settings-error-text" role="alert">
            {error}
          </p>
        )}
        <div className="settings-form-actions">
          <button type="submit" className="button" data-variant="primary">
            Add host
          </button>
        </div>
      </form>
    </SettingsPopover>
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
