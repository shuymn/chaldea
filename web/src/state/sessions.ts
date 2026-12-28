import { summaryOf } from "./prompt";
import type { Message } from "./message";
import type { QueueItem, Session } from "./protocol";
import type { Transcript } from "./transcript";

export type SessionFilter = {
  host: string | null;
  includeSettled: boolean;
  includeArchived: boolean;
};

export const defaultFilter: SessionFilter = {
  host: null,
  includeSettled: false,
  includeArchived: false,
};

export function isFiltering(filter: SessionFilter): boolean {
  return filter.host !== null || filter.includeSettled || filter.includeArchived;
}

export type Sections = { main: Session[]; working: Session[]; settled: Session[] };
export type SectionName = keyof Sections;
export type HeldSection = { id: string; section: SectionName };

export function sectionSessions(
  sessions: readonly Session[],
  filter: SessionFilter,
  matches: ReadonlySet<string> | null,
  held: HeldSection | null = null,
): Sections {
  const sections: Sections = { main: [], working: [], settled: [] };
  const visible = sessions
    .filter(
      ({ kind, host, id }) =>
        kind === "main" &&
        (filter.host === null || filter.host === host) &&
        (matches === null || matches.has(id)),
    )
    .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  for (const session of visible) {
    if (session.lifecycle === "archived" && !filter.includeArchived) {
      continue;
    }
    if (held?.id === session.id) {
      sections[held.section].push(session);
    } else if (session.lifecycle === "archived") {
      sections.main.push(session);
    } else if (session.lifecycle === "settled") {
      sections[filter.includeSettled ? "main" : "settled"].push(session);
    } else {
      sections[session.status === "working" ? "working" : "main"].push(session);
    }
  }
  return sections;
}

export type SessionMap = Readonly<Record<string, Session>>;

export function descendantsOf(sessions: SessionMap, ancestorId: string | null): Session[] {
  if (ancestorId === null) {
    return [];
  }
  const children = Map.groupBy(Object.values(sessions), ({ parentId }) => parentId);
  const visited = new Set([ancestorId]);
  const descendants: Session[] = [];
  const pending = [ancestorId];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    for (const child of children.get(id) ?? []) {
      if (!visited.has(child.id)) {
        visited.add(child.id);
        descendants.push(child);
        pending.push(child.id);
      }
    }
  }
  return descendants;
}

export function familyOf(sessions: SessionMap, mainId: string | null): ReadonlySet<string | null> {
  return new Set([mainId, ...descendantsOf(sessions, mainId).map(({ id }) => id)]);
}

export function lineageOf(sessions: SessionMap, sessionId: string): string[] {
  const lineage = [sessionId];
  let parentId = sessions[sessionId]?.parentId;
  while (parentId && sessions[parentId] && !lineage.includes(parentId)) {
    lineage.push(parentId);
    parentId = sessions[parentId]?.parentId;
  }
  return lineage;
}

export function rootOf(sessions: SessionMap, sessionId: string): string {
  return lineageOf(sessions, sessionId).at(-1) ?? sessionId;
}

export function writableSessionId(sessions: SessionMap, sessionId: string): string {
  return lineageOf(sessions, sessionId).find((id) => !sessions[id]?.readOnly) ?? sessionId;
}

export function isRunning({ status }: Session): boolean {
  return status === "working" || status === "approval" || status === "input";
}

export function isProminent(session: Session): boolean {
  return session.lifecycle === "active" && (session.unread || isRunning(session));
}

export function baseName(path: string): string {
  return path.replace(/\/+$/, "").split("/").at(-1) ?? path;
}

function repositoryName({ cwd, branch }: Session): string {
  const directory = baseName(cwd);
  const suffix = `-${baseName(branch)}`;
  return branch.startsWith("chaldea/") && directory.endsWith(suffix)
    ? directory.slice(0, -suffix.length)
    : directory;
}

export function sessionLocation(session: Session, hostName: string, scratchDir: string): string {
  const repository = session.cwd === scratchDir ? "" : ` · ${repositoryName(session)}`;
  const extra = session.additionalDirectories.length;
  return `${hostName}${repository}${extra > 0 ? ` +${extra}` : ""}`;
}

export function sessionTitle(session: Session, transcript: Transcript | undefined): string {
  if (session.title !== "") {
    return session.title;
  }
  const first = transcript?.order[0];
  const prompt = first === undefined ? undefined : transcript?.turns[first]?.prompt;
  return (
    (prompt && summaryOf(prompt).split("\n")[0]) ||
    (session.kind === "side" ? "Side chat" : "Untitled session")
  );
}

export function handoffOrigin(
  sessions: SessionMap,
  transcripts: Readonly<Record<string, Transcript>>,
  sessionId: string,
  fromSession: string,
): string {
  if (sessions[sessionId]?.kind === "side") {
    return "the main chat";
  }
  const origin = sessions[fromSession];
  return origin ? sessionTitle(origin, transcripts[fromSession]) : "another session";
}

type Traces = {
  transcript: Transcript | undefined;
  queue: readonly QueueItem[] | undefined;
  draft: Message;
};

export function isUntouched(
  session: Session | undefined,
  { transcript, queue = [], draft }: Traces,
): boolean {
  return (
    session?.kind === "side" &&
    session.status === "idle" &&
    queue.length === 0 &&
    draft.length === 0 &&
    transcript?.loaded === true &&
    !transcript.hasEarlier &&
    transcript.order.every((id) => transcript.turns[id]?.phase === "detached")
  );
}
