import { Menu } from "@base-ui/react/menu";
import { Check, ChevronDown, GitBranch, Plus } from "lucide-react";

import type { Worktree } from "../state/protocol";
import { baseName } from "../state/sessions";
import { ScrollPane } from "./ScrollPane";

export type WorktreeChoice = { worktree: string; newWorktree: boolean };

type WorktreePickerProps = {
  worktrees: readonly Worktree[];
  choice: WorktreeChoice;
  onChange: (choice: WorktreeChoice) => void;
};

const createValue = "new";

function worktreeName({ path, branch }: Worktree): string {
  return branch || baseName(path);
}

export function WorktreePicker({ worktrees, choice, onChange }: WorktreePickerProps) {
  const selected =
    worktrees.find(({ path }) => path === choice.worktree) ??
    worktrees.find(({ isMain }) => isMain);
  const label = choice.newWorktree ? "New worktree" : selected ? worktreeName(selected) : "…";
  return (
    <Menu.Root>
      <Menu.Trigger className="ghost-trigger scope-trigger" aria-label={`Worktree: ${label}`}>
        <GitBranch size={14} aria-hidden />
        <span className="truncate">{label}</span>
        <ChevronDown size={12} aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="floating" align="start" sideOffset={4}>
          <Menu.Popup className="menu" aria-label="Worktree">
            <ScrollPane fade>
              <Menu.RadioGroup
                value={choice.newWorktree ? createValue : (selected?.path ?? choice.worktree)}
                onValueChange={(path: string) =>
                  onChange(
                    path === createValue
                      ? { worktree: "", newWorktree: true }
                      : { worktree: path, newWorktree: false },
                  )
                }
              >
                {worktrees.map((worktree) => (
                  <Menu.RadioItem
                    key={worktree.path}
                    value={worktree.path}
                    className="menu-item"
                    title={worktree.path}
                    closeOnClick
                  >
                    <span className="truncate">
                      {worktreeName(worktree)}
                      {worktree.isMain && " (Local)"}
                    </span>
                    <Menu.RadioItemIndicator className="menu-check">
                      <Check size={12} aria-hidden />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                ))}
                <Menu.Separator className="menu-separator" />
                <Menu.RadioItem value={createValue} className="menu-item" closeOnClick>
                  <Plus size={14} aria-hidden />
                  <span className="truncate">New worktree</span>
                  <Menu.RadioItemIndicator className="menu-check">
                    <Check size={12} aria-hidden />
                  </Menu.RadioItemIndicator>
                </Menu.RadioItem>
              </Menu.RadioGroup>
            </ScrollPane>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
