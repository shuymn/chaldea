import { Tooltip } from "@base-ui/react/tooltip";
import type { ComposerActions } from "@earendil-works/elanor-react";
import { Folder, Plus, Server, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { openSession, parseRoute } from "../client/route";
import { useQuery } from "../client/useQuery";
import {
  agentColumns,
  hasProjection,
  noSelections,
  offeredSelections,
  select,
  type Selections,
} from "../state/agent-config";
import type { Repository } from "../state/protocol";
import { baseName } from "../state/sessions";
import { AgentConfig } from "./AgentConfig";
import { ComposerSurface, type Message } from "./ComposerSurface";
import { RepositoryPicker } from "./RepositoryPicker";
import { WorktreePicker } from "./WorktreePicker";

type AgentChoice = { target: string; selections: Selections };
type Draft = {
  message: Message;
  repository: string;
  worktree: string;
  newWorktree: boolean;
  additionalDirectories: string[];
  agent: AgentChoice | null;
};

const draftKey = "draft:new";
const agentPreference = "newSessionAgent";
const host = "";
const noProject = { repository: "", worktree: "", newWorktree: false };
const emptyDraft: Draft = { ...noProject, message: [], additionalDirectories: [], agent: null };
const noRepositories: Repository[] = [];

function ClearableChip(props: { clearLabel: string; onClear: () => void; children: ReactNode }) {
  return (
    <div className="chip">
      <Tooltip.Root>
        <Tooltip.Trigger
          delay={0}
          className="chip-clear"
          aria-label={props.clearLabel}
          onClick={props.onClear}
        >
          <X size={12} aria-hidden />
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Positioner className="floating" side="top" sideOffset={8}>
            <Tooltip.Popup className="tooltip">{props.clearLabel}</Tooltip.Popup>
          </Tooltip.Positioner>
        </Tooltip.Portal>
      </Tooltip.Root>
      {props.children}
    </div>
  );
}

function ScopeBar({ draft, change }: { draft: Draft; change: (changes: Partial<Draft>) => void }) {
  const hostName = useDaemonState((state) => state.hosts.find(({ id }) => id === host)?.name);
  const repositories = useQuery("discovery.repos", { host })?.repositories ?? noRepositories;
  const worktrees =
    useQuery(
      "discovery.worktrees",
      draft.repository === "" ? null : { host, repository: draft.repository },
    )?.worktrees ?? [];
  const openRepository = (repository: string) =>
    change({
      ...noProject,
      repository,
      additionalDirectories: draft.additionalDirectories.filter((path) => path !== repository),
    });

  return (
    <div className="scope-bar">
      <span className="scope-host">
        <Server size={14} aria-hidden />
        {hostName}
      </span>
      {draft.repository === "" ? (
        <RepositoryPicker
          label="Project"
          repositories={repositories}
          value=""
          onChange={openRepository}
          trigger={
            <button type="button" className="ghost-trigger scope-trigger">
              <Folder size={14} aria-hidden />
              No project
            </button>
          }
        />
      ) : (
        <>
          <ClearableChip clearLabel="Work without a project" onClear={() => change(noProject)}>
            <RepositoryPicker
              label="Project"
              repositories={repositories}
              value={draft.repository}
              onChange={openRepository}
              trigger={
                <button type="button" className="chip-label" title={draft.repository}>
                  {baseName(draft.repository)}
                </button>
              }
            />
          </ClearableChip>
          <WorktreePicker worktrees={worktrees} choice={draft} onChange={change} />
        </>
      )}
      {draft.additionalDirectories.map((path) => (
        <ClearableChip
          key={path}
          clearLabel={`Remove ${baseName(path)}`}
          onClear={() =>
            change({
              additionalDirectories: draft.additionalDirectories.filter((other) => other !== path),
            })
          }
        >
          <span className="chip-label" title={path}>
            {baseName(path)}
          </span>
        </ClearableChip>
      ))}
      <RepositoryPicker
        multiple
        label="Additional directories"
        repositories={repositories.filter(({ path }) => path !== draft.repository)}
        value={draft.additionalDirectories}
        onChange={(additionalDirectories) => change({ additionalDirectories })}
        trigger={
          <button type="button" className="icon-button scope-add">
            <Plus size={14} aria-hidden />
          </button>
        }
      />
    </div>
  );
}

export function NewSession() {
  const daemon = useDaemon();
  const connected = useDaemonState((state) => state.connection === "open");
  const stored = useDaemonState((state) => state.drafts[draftKey]) as Partial<Draft> | undefined;
  const remembered = useDaemonState((state) => state.preferences[agentPreference]) as
    | AgentChoice
    | undefined;
  const targets = useDaemonState((state) => state.targets);
  const [submitting, setSubmitting] = useState(false);
  const composer = useRef<ComposerActions>(null);

  const draft: Draft = { ...emptyDraft, ...stored };
  const chosen = [draft.agent, remembered].find((choice) =>
    targets.some(({ id }) => id === choice?.target),
  ) ?? { target: targets[0]?.id ?? "", selections: noSelections };
  const projection = targets.find(({ id }) => id === chosen.target);
  const agent = hasProjection(projection)
    ? { ...chosen, selections: offeredSelections(projection, chosen.selections) }
    : chosen;
  const needsProbe = connected && projection !== undefined && !hasProjection(projection);

  useEffect(() => {
    if (needsProbe) {
      void daemon.probe(agent.target);
    }
  }, [daemon, needsProbe, agent.target]);

  useEffect(() => composer.current?.focus(), []);

  const change = (changes: Partial<Draft>) =>
    daemon.saveDraft(draftKey, { ...emptyDraft, ...stored, ...changes });

  const submit = async (text: string) => {
    if (agent.target === "") {
      daemon.report(new Error("No agent is configured"));
      return;
    }
    setSubmitting(true);
    try {
      const session = await daemon.createSession({
        host,
        target: agent.target,
        kind: "main",
        repository: draft.repository,
        worktree: draft.worktree,
        newWorktree: draft.newWorktree,
        additionalDirectories: draft.additionalDirectories,
        configOptions: agent.selections.configOptions,
        modeId: agent.selections.modeId,
      });
      daemon.savePreference(agentPreference, agent);
      daemon.saveDraft(draftKey, null);
      if (parseRoute(window.location.hash) === null) {
        openSession(session.id);
      }
      if (!(await daemon.attempt("session.prompt", { sessionId: session.id, text }))) {
        daemon.saveDraft(`session:${session.id}`, [text]);
      }
    } catch (error) {
      daemon.report(error);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="hero">
      <div className="hero-column">
        <ScopeBar draft={draft} change={change} />
        <ComposerSurface
          variant="draft"
          historyKey={draftKey}
          placeholder="Ask anything…"
          value={draft.message}
          disabled={submitting}
          actionsRef={composer}
          onChange={(message) => change({ message })}
          onSubmit={(text) => void submit(text)}
          controls={
            <AgentConfig
              side="bottom"
              target={agent.target}
              targets={targets.map(({ id }) => id)}
              columns={projection ? agentColumns(projection, agent.selections) : {}}
              onTarget={(target) => {
                if (target !== agent.target) {
                  change({ agent: { target, selections: noSelections } });
                }
                void daemon.probe(target);
              }}
              onSelect={(setting, value) =>
                change({
                  agent: { ...agent, selections: select(agent.selections, setting, value) },
                })
              }
            />
          }
        />
      </div>
    </div>
  );
}
