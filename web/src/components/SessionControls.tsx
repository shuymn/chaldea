import { useMobile } from "../host/posture";
import type { Session } from "../state/protocol";
import { AgentConfig, ComposerAgent } from "./AgentConfig";
import { ContextRing } from "./ContextRing";

export function SessionControls({ session }: { session: Session }) {
  const mobile = useMobile();
  const scope = { kind: "session" as const, session };
  return (
    <>
      <ContextRing usage={session.config.usage} />
      {mobile ? <ComposerAgent scope={scope} /> : <AgentConfig side="top" scope={scope} />}
    </>
  );
}
