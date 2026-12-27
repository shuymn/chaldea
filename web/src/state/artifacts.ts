import type { Artifact } from "./protocol";
import type { State } from "./reducer";
import { familyOf } from "./sessions";

export function artifactsOf(
  { sessions, artifacts }: Pick<State, "sessions" | "artifacts">,
  mainId: string | null,
): readonly Artifact[] {
  const family = familyOf(sessions, mainId);
  return Object.values(artifacts)
    .filter(({ sessionId }) => family.has(sessionId))
    .toReversed();
}
