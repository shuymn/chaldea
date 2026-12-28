import { FolderGit2, FolderPlus, Plus, Search, X } from "lucide-react";
import { useState } from "react";

import { useImeGuard } from "../input/useImeGuard";
import type { Repository, Worktree } from "../state/protocol";
import { baseName } from "../state/sessions";
import { repositoryNames } from "./RepositoryPicker";
import { ScrollPane } from "./ScrollPane";
import { Sheet, SheetOption } from "./Sheet";
import { selectedWorktree, worktreeName, type WorktreeChoice } from "./WorktreePicker";

type RepositoryListProps = {
  repositories: readonly Repository[];
  selected: readonly string[];
  role: "radio" | "checkbox";
  label: string;
  onSelect: (path: string) => void;
};

function RepositoryList({ repositories, selected, role, label, onSelect }: RepositoryListProps) {
  const [query, setQuery] = useState("");
  const ime = useImeGuard();
  const text = query.trim().toLowerCase();
  const nameOf = repositoryNames(repositories);
  const shown = repositories.filter(({ path }) => nameOf(path).toLowerCase().includes(text));
  return (
    <>
      <div className="sheet-search">
        <Search size={14} aria-hidden />
        <input
          autoComplete="off"
          data-1p-ignore
          type="search"
          className="search-input"
          placeholder="Search repositories"
          aria-label="Search repositories"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          {...ime}
        />
      </div>
      <ScrollPane>
        <div
          className="sheet-rows"
          role={role === "radio" ? "radiogroup" : "group"}
          aria-label={label}
        >
          {shown.map(({ path }) => (
            <SheetOption
              key={path}
              role={role}
              title={path}
              selected={selected.includes(path)}
              onSelect={() => onSelect(path)}
            >
              <span className="truncate">{nameOf(path)}</span>
            </SheetOption>
          ))}
          {shown.length === 0 && <p className="menu-empty">No repositories found</p>}
        </div>
      </ScrollPane>
    </>
  );
}

function WorktreeList(props: {
  worktrees: readonly Worktree[];
  choice: WorktreeChoice;
  onSelect: (choice: WorktreeChoice) => void;
}) {
  const { worktrees, choice, onSelect } = props;
  const selected = choice.newWorktree ? undefined : selectedWorktree(worktrees, choice);
  return (
    <>
      <h2 className="sheet-title">Worktree</h2>
      <ScrollPane className="sheet-worktrees">
        <div className="sheet-rows" role="radiogroup" aria-label="Worktree">
          {worktrees.map((worktree) => (
            <SheetOption
              key={worktree.path}
              title={worktree.path}
              selected={worktree === selected}
              onSelect={() => onSelect({ worktree: worktree.path, newWorktree: false })}
            >
              <span className="truncate">
                {worktreeName(worktree)}
                {worktree.isMain && " (Local)"}
              </span>
            </SheetOption>
          ))}
          <SheetOption
            selected={choice.newWorktree}
            onSelect={() => onSelect({ worktree: "", newWorktree: true })}
          >
            <Plus size={14} aria-hidden />
            <span className="truncate">New worktree</span>
          </SheetOption>
        </div>
      </ScrollPane>
    </>
  );
}

type ScopeChipProps = {
  repositories: readonly Repository[];
  worktrees: readonly Worktree[];
  repository: string;
  choice: WorktreeChoice;
  onRepository: (path: string) => void;
  onWorktree: (choice: WorktreeChoice) => void;
  onClear: () => void;
};

export function ScopeChip(props: ScopeChipProps) {
  const { repositories, worktrees, repository, choice } = props;
  const [open, setOpen] = useState(false);
  const chosen = repository !== "";
  const selected = selectedWorktree(worktrees, choice);
  const branch = choice.newWorktree ? "New worktree" : selected && worktreeName(selected);
  const label = chosen ? [baseName(repository), branch].filter(Boolean).join(" · ") : "No project";
  return (
    <div className="scope-chip">
      <button
        type="button"
        className="scope-chip-label"
        aria-label={`Project: ${label}`}
        onClick={() => setOpen(true)}
      >
        <FolderGit2 size={14} aria-hidden />
        <span className="truncate">{label}</span>
      </button>
      {chosen && (
        <button
          type="button"
          className="scope-chip-clear"
          aria-label="Work without a project"
          onClick={props.onClear}
        >
          <X size={14} aria-hidden />
        </button>
      )}
      <Sheet label="Project" open={open} onOpenChange={setOpen}>
        {chosen && (
          <WorktreeList
            worktrees={worktrees}
            choice={choice}
            onSelect={(next) => {
              props.onWorktree(next);
              setOpen(false);
            }}
          />
        )}
        <h2 className="sheet-title">Repository</h2>
        <RepositoryList
          label="Repository"
          role="radio"
          repositories={repositories}
          selected={[repository]}
          onSelect={props.onRepository}
        />
      </Sheet>
    </div>
  );
}

type DirectorySheetProps = {
  repositories: readonly Repository[];
  value: readonly string[];
  onChange: (paths: string[]) => void;
};

export function DirectorySheet({ repositories, value, onChange }: DirectorySheetProps) {
  const [open, setOpen] = useState(false);
  const added = value.length;
  return (
    <>
      <button
        type="button"
        className="host-chip"
        aria-label={added > 0 ? `Add directory, ${added} added` : "Add directory"}
        onClick={() => setOpen(true)}
      >
        {added > 0 ? (
          <>
            <FolderPlus size={14} aria-hidden />+{added}
          </>
        ) : (
          <Plus size={14} aria-hidden />
        )}
      </button>
      <Sheet label="Add directory" open={open} onOpenChange={setOpen}>
        <h2 className="sheet-title">Add directory</h2>
        <RepositoryList
          label="Additional directories"
          role="checkbox"
          repositories={repositories}
          selected={value}
          onSelect={(path) =>
            onChange(
              value.includes(path) ? value.filter((other) => other !== path) : [...value, path],
            )
          }
        />
      </Sheet>
    </>
  );
}
