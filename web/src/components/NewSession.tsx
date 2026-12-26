import { Tooltip } from "@base-ui/react/tooltip";
import { Folder, FolderPlus, Plus, Server, X } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useQuery } from "../client/useQuery";
import { useWorkspaceController } from "../host/workspace";
import { useEnabledTargets } from "../client/useTargetProjection";
import { firstEnabled } from "../state/agent-config";
import { promptOf, readMessage, sessionDraftKey, type Message } from "../state/message";
import type { Repository } from "../state/protocol";
import { baseName } from "../state/sessions";
import { AgentConfig } from "./AgentConfig";
import { ComposerSurface } from "./ComposerSurface";
import { GhostSelect } from "./GhostSelect";
import {
  lastAgentsPreference,
  useDefaultAgent,
  useDefaultHost,
  useHostSelections,
  usePreference,
  type AgentChoices,
} from "./preferences";
import { RepositoryPicker, repositoryNames } from "./RepositoryPicker";
import { ScrollPane } from "./ScrollPane";
import { WorktreePicker } from "./WorktreePicker";

type Draft = {
  message: Message;
  host: string | null;
  repository: string;
  worktree: string;
  newWorktree: boolean;
  additionalDirectories: string[];
  agents: AgentChoices;
};

const draftKey = "draft:new";
const noWorktree = { worktree: "", newWorktree: false };
const noProject = { ...noWorktree, repository: "", additionalDirectories: [] };
const emptyDraft: Draft = { ...noProject, message: [], host: null, agents: {} };
const noRepositories: Repository[] = [];

function ProjectChip(props: {
  repository: string;
  repositories: readonly Repository[];
  onChange: (repository: string) => void;
  onClear: () => void;
}) {
  const { repository, repositories, onChange, onClear } = props;
  return (
    <div className="chip">
      <Tooltip.Root>
        <Tooltip.Trigger
          delay={0}
          className="chip-clear"
          aria-label="Work without a project"
          onClick={onClear}
        >
          <Folder size={14} className="chip-icon" aria-hidden />
          <X size={12} className="chip-clear-icon" aria-hidden />
        </Tooltip.Trigger>
        <TooltipPopup>Work without a project</TooltipPopup>
      </Tooltip.Root>
      <RepositoryPicker
        label="Project"
        repositories={repositories}
        value={repository}
        onChange={onChange}
        trigger={
          <button type="button" className="chip-label" title={repository}>
            {baseName(repository)}
          </button>
        }
      />
    </div>
  );
}

function TooltipPopup({ children }: { children: ReactNode }) {
  return (
    <Tooltip.Portal>
      <Tooltip.Positioner className="floating" side="top" sideOffset={8}>
        <Tooltip.Popup className="tooltip">{children}</Tooltip.Popup>
      </Tooltip.Positioner>
    </Tooltip.Portal>
  );
}

function AdditionalDirectories(props: {
  repositories: readonly Repository[];
  value: string[];
  onChange: (paths: string[]) => void;
}) {
  const { repositories, value, onChange } = props;
  const empty = value.length === 0;
  return (
    <Tooltip.Root disabled={empty}>
      <RepositoryPicker
        multiple
        label="Additional directories"
        repositories={repositories}
        value={value}
        onChange={onChange}
        trigger={
          <Tooltip.Trigger delay={0} className={empty ? "icon-button" : "scope-added"}>
            {empty ? (
              <Plus size={14} aria-hidden />
            ) : (
              <>
                <FolderPlus size={12} aria-hidden />+{value.length}
              </>
            )}
          </Tooltip.Trigger>
        }
      />
      <TooltipPopup>{value.map(repositoryNames(repositories)).join(" · ")}</TooltipPopup>
    </Tooltip.Root>
  );
}

function ScopeBar(props: {
  host: string;
  draft: Draft;
  change: (changes: Partial<Draft>) => void;
}) {
  const { host, draft, change } = props;
  const hosts = useDaemonState((state) => state.hosts);
  const repositories = useQuery("discovery.repos", { host })?.repositories ?? noRepositories;
  const worktrees =
    useQuery(
      "discovery.worktrees",
      draft.repository === "" ? null : { host, repository: draft.repository },
    )?.worktrees ?? [];
  const openRepository = (repository: string) =>
    change({
      ...noWorktree,
      repository,
      additionalDirectories: draft.additionalDirectories.filter((path) => path !== repository),
    });

  return (
    <div className="scope-bar">
      {(hosts.length > 1 || host !== "") && (
        <GhostSelect
          label="Host"
          chip={<Server size={14} aria-hidden />}
          choices={hosts.map(({ id, name }) => ({ value: id, name }))}
          value={host}
          onChange={(id) => change({ ...noProject, host: id })}
        />
      )}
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
          <ProjectChip
            repository={draft.repository}
            repositories={repositories}
            onChange={openRepository}
            onClear={() => change(noProject)}
          />
          <WorktreePicker worktrees={worktrees} choice={draft} onChange={change} />
          <AdditionalDirectories
            repositories={repositories.filter(({ path }) => path !== draft.repository)}
            value={draft.additionalDirectories}
            onChange={(additionalDirectories) => change({ additionalDirectories })}
          />
        </>
      )}
    </div>
  );
}

export function NewSession({ focused }: { focused: boolean }) {
  const daemon = useDaemon();
  const workspace = useWorkspaceController();
  const stored = useDaemonState((state) => state.drafts[draftKey]) as Partial<Draft> | undefined;
  const hosts = useDaemonState((state) => state.hosts);
  const defaultHost = useDefaultHost();
  const [submitting, setSubmitting] = useState(false);

  const restored: Draft = {
    ...emptyDraft,
    ...stored,
    message: readMessage(stored?.message),
  };
  const draft = restored.repository === "" ? { ...restored, ...noProject } : restored;
  const host = hosts.find(({ id }) => id === draft.host)?.id ?? defaultHost;
  const defaultAgent = useDefaultAgent(host);
  const agent = firstEnabled(useEnabledTargets(host), [draft.agents[host], defaultAgent]);
  const defaultsOf = useHostSelections(host);
  const lastAgents = usePreference<AgentChoices>(lastAgentsPreference);

  const change = (changes: Partial<Draft>) => daemon.saveDraft(draftKey, { ...draft, ...changes });

  const submit = async (message: Message) => {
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
      daemon.savePreference(lastAgentsPreference, { ...lastAgents, [host]: agent });
      daemon.saveDraft(draftKey, null);
      workspace.created(session.id);
      const prompt = { sessionId: session.id, ...promptOf(message) };
      if (!(await daemon.attempt("session.prompt", prompt))) {
        daemon.saveDraft(sessionDraftKey(session.id), message);
      }
    } catch (error) {
      daemon.report(error);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ScrollPane className="hero-scroll" viewportClassName="hero">
      <div className="hero-column">
        <ScopeBar host={host} draft={draft} change={change} />
        <ComposerSurface
          variant="draft"
          autoFocus={focused}
          historyKey={draftKey}
          placeholder="Ask anything…"
          value={draft.message}
          disabled={submitting}
          onChange={(message) => change({ message })}
          onSubmit={(message) => void submit(message)}
          controls={
            <AgentConfig
              side="bottom"
              scope={{
                kind: "draft",
                host,
                ...agent,
                defaultsOf,
                onChange: (next) => change({ agents: { ...draft.agents, [host]: next } }),
              }}
            />
          }
        />
      </div>
    </ScrollPane>
  );
}
