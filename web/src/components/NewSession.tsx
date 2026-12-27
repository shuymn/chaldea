import { Tooltip } from "@base-ui/react/tooltip";
import { Folder, FolderPlus, Plus, Server, X } from "lucide-react";
import { useState } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useQuery } from "../client/useQuery";
import { useMobile } from "../host/posture";
import { useWorkspaceController } from "../host/workspace";
import { useEnabledTargets } from "../client/useTargetProjection";
import { firstEnabled } from "../state/agent-config";
import { promptOf, readMessage, sessionDraftKey, type Message } from "../state/message";
import type { Host, Repository, Worktree } from "../state/protocol";
import { baseName } from "../state/sessions";
import { AgentConfig, ComposerAgent, type AgentConfigScope } from "./AgentConfig";
import { TooltipPopup } from "./TooltipPopup";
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
import { DirectorySheet, ScopeChip } from "./ScopeSheets";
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
const noWorktrees: Worktree[] = [];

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

type Scope = {
  host: string;
  hosts: readonly Host[];
  draft: Draft;
  repositories: readonly Repository[];
  worktrees: readonly Worktree[];
  change: (changes: Partial<Draft>) => void;
  openRepository: (repository: string) => void;
};

function useScope(host: string, draft: Draft, change: Scope["change"]): Scope {
  const hosts = useDaemonState((state) => state.hosts);
  const repositories = useQuery("discovery.repos", { host })?.repositories ?? noRepositories;
  const worktrees =
    useQuery(
      "discovery.worktrees",
      draft.repository === "" ? null : { host, repository: draft.repository },
    )?.worktrees ?? noWorktrees;
  const openRepository = (repository: string) =>
    change({
      ...noWorktree,
      repository,
      additionalDirectories: draft.additionalDirectories.filter((path) => path !== repository),
    });
  return { host, hosts, draft, repositories, worktrees, change, openRepository };
}

function HostChip({ host, hosts, change }: Scope) {
  return (
    <GhostSelect
      label="Host"
      chip={<Server size={14} aria-hidden />}
      choices={hosts.map(({ id, name }) => ({ value: id, name }))}
      value={host}
      onChange={(id) => change({ ...noProject, host: id })}
    />
  );
}

function AddedDirectories({ draft, repositories, change }: Scope) {
  return (
    <AdditionalDirectories
      repositories={repositories.filter(({ path }) => path !== draft.repository)}
      value={draft.additionalDirectories}
      onChange={(additionalDirectories) => change({ additionalDirectories })}
    />
  );
}

function ScopeBar(scope: Scope) {
  const { host, hosts, draft, repositories, worktrees, change, openRepository } = scope;
  return (
    <div className="scope-bar">
      {(hosts.length > 1 || host !== "") && <HostChip {...scope} />}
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
          <AddedDirectories {...scope} />
        </>
      )}
    </div>
  );
}

function ScopeChips(scope: Scope) {
  const { draft, repositories, worktrees, change, openRepository } = scope;
  return (
    <div className="scope-bar">
      <HostChip {...scope} />
      <ScopeChip
        repositories={repositories}
        worktrees={worktrees}
        repository={draft.repository}
        additional={draft.additionalDirectories.length}
        choice={draft}
        onRepository={openRepository}
        onWorktree={change}
        onClear={() => change(noProject)}
      />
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

  const scope = useScope(host, draft, change);
  const mobile = useMobile();
  const agentScope: AgentConfigScope = {
    kind: "draft",
    host,
    ...agent,
    defaultsOf,
    onChange: (next) => change({ agents: { ...draft.agents, [host]: next } }),
  };
  const composer = {
    variant: "draft" as const,
    autoFocus: focused,
    historyKey: draftKey,
    value: draft.message,
    disabled: submitting,
    onChange: (message: Message) => change({ message }),
    onSubmit: (message: Message) => void submit(message),
  };

  if (mobile) {
    return (
      <div className="conversation">
        <div className="greeting">
          <h1 className="greeting-name">Chaldea</h1>
          <p className="greeting-question">What do you want to build?</p>
        </div>
        <div className="composer-dock">
          <ScopeChips {...scope} />
          <ComposerSurface
            {...composer}
            placeholder="Ask or build anything…"
            add={
              <DirectorySheet
                repositories={scope.repositories.filter(({ path }) => path !== draft.repository)}
                value={draft.additionalDirectories}
                onChange={(additionalDirectories) =>
                  draft.repository === ""
                    ? scope.openRepository(additionalDirectories[0] ?? "")
                    : change({ additionalDirectories })
                }
              />
            }
            controls={<ComposerAgent scope={agentScope} />}
          />
        </div>
      </div>
    );
  }
  return (
    <ScrollPane className="hero-scroll" viewportClassName="hero">
      <div className="hero-column">
        <ScopeBar {...scope} />
        <ComposerSurface
          {...composer}
          placeholder="Ask anything…"
          controls={<AgentConfig side="bottom" scope={agentScope} />}
        />
      </div>
    </ScrollPane>
  );
}
