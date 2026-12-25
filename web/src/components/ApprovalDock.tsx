import { ShieldAlert } from "lucide-react";
import { useState } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import type { PermissionOption, Session } from "../state/protocol";
import { presentStep } from "../state/steps";
import type { PendingPermission } from "../state/transcript";
import { ScrollPane } from "./ScrollPane";

const choices = [
  { variant: "decline", label: "Decline" },
  { variant: "remember", label: "Allow for session" },
  { variant: "approve", label: "Approve" },
] as const;

function variantOf({ kind }: PermissionOption): (typeof choices)[number]["variant"] {
  switch (kind) {
    case "reject_once":
    case "reject_always":
      return "decline";
    case "allow_always":
      return "remember";
    default:
      return "approve";
  }
}

function Approval(props: { session: Session; permission: PendingPermission; total: number }) {
  const { session, permission, total } = props;
  const daemon = useDaemon();
  const [answering, setAnswering] = useState(false);
  const view = presentStep(permission.toolCall, { cwd: session.cwd, active: true });

  const respond = async (optionId: string) => {
    setAnswering(true);
    const { permissionId } = permission;
    const answer = { sessionId: session.id, permissionId, optionId };
    if (!(await daemon.attempt("permission.respond", answer))) {
      setAnswering(false);
    }
  };

  return (
    <section className="approval" aria-label="Approval request">
      <header className="approval-header">
        <ShieldAlert size={14} aria-hidden />
        <span className="approval-title">{view.request}</span>
        {total > 1 && <span className="approval-count">1 of {total}</span>}
      </header>
      <div className="approval-subject">
        <ScrollPane fade className="approval-scroll">
          <pre className="approval-command">{view.detail.fullCommand || view.target}</pre>
        </ScrollPane>
        <div className="approval-cwd">cwd: {session.cwd}</div>
      </div>
      <div className="approval-actions">
        {choices.flatMap(({ variant, label }) => {
          const options = permission.options.filter((option) => variantOf(option) === variant);
          return options.map((option) => (
            <button
              key={option.optionId}
              type="button"
              className="approval-action"
              data-variant={variant}
              title={option.name}
              disabled={answering}
              onClick={() => void respond(option.optionId)}
            >
              {options.length > 1 ? option.name : label}
            </button>
          ));
        })}
      </div>
    </section>
  );
}

export function ApprovalDock({ session }: { session: Session }) {
  const permissions = useDaemonState((state) => state.transcripts[session.id]?.permissions);
  const permission = permissions?.[0];
  return permission ? (
    <Approval
      key={permission.permissionId}
      session={session}
      permission={permission}
      total={permissions?.length ?? 1}
    />
  ) : null;
}
