export type TerminalMode = 'closed' | 'hidden' | 'docked' | 'window';
export type TerminalBounds = { x: number; y: number; width: number; height: number };
export type TerminalDirection = 'rows' | 'columns';
export const maxTerminals = 8;
export const maxSplits = 4;

export interface TerminalTab {
  id: number;
  panes: number[];
  direction: TerminalDirection;
  selected: number;
}

export interface TerminalLayout {
  tabs: TerminalTab[];
  active: number;
  next: number;
}

export type TerminalAction =
  | { type: 'add' }
  | { type: 'rotate' }
  | { type: 'split'; direction: TerminalDirection }
  | { type: 'select' | 'remove' | 'restart'; pane: number };

export function terminalCount(layout: TerminalLayout) {
  return layout.tabs.reduce((count, tab) => count + tab.panes.length, 0);
}

export function updateLayout(layout: TerminalLayout, action: TerminalAction): TerminalLayout {
  const { tabs, active, next } = layout;
  if ((action.type === 'add' || action.type === 'split') && terminalCount(layout) >= maxTerminals) return layout;
  if (action.type === 'add') {
    const tab: TerminalTab = { id: next, panes: [next], direction: 'rows', selected: next };
    return { tabs: [...tabs, tab], active: next, next: next + 1 };
  }
  if (action.type === 'rotate') {
    const index = tabs.findIndex(tab => tab.id === active);
    const tab = tabs[index];
    if (!tab || tab.panes.length < 2) return layout;
    return { ...layout, tabs: tabs.with(index, { ...tab, direction: tab.direction === 'rows' ? 'columns' : 'rows' }) };
  }
  const index = tabs.findIndex(tab => action.type === 'split' ? tab.id === active : tab.panes.includes(action.pane));
  if (index < 0) return layout;
  const tab = tabs[index];
  const replace = (value: TerminalTab) => tabs.with(index, value);
  switch (action.type) {
    case 'select':
      if (active === tab.id && tab.selected === action.pane) return layout;
      return { ...layout, active: tab.id, tabs: replace({ ...tab, selected: action.pane }) };
    case 'split':
      if (tab.panes.length >= maxSplits) return layout;
      return { active, next: next + 1, tabs: replace({
        ...tab, selected: next, direction: action.direction, panes: [...tab.panes, next],
      }) };
    case 'restart':
      return { active: tab.id, next: next + 1, tabs: replace({
        ...tab, selected: next, panes: tab.panes.with(tab.panes.indexOf(action.pane), next),
      }) };
    case 'remove': {
      const panes = tab.panes.filter(id => id !== action.pane);
      if (panes.length) {
        const selected = tab.selected === action.pane
          ? panes[Math.min(tab.panes.indexOf(action.pane), panes.length - 1)] : tab.selected;
        return { ...layout, tabs: replace({ ...tab, panes, selected }) };
      }
      const remaining = tabs.toSpliced(index, 1);
      return { tabs: remaining, next, active: active === tab.id ? (remaining[index] ?? remaining.at(-1))?.id ?? 0 : active };
    }
  }
}

export function initialLayout() {
  return updateLayout({ tabs: [], active: 0, next: 1 }, { type: 'add' });
}

export function dockSize(available: number, stacked: boolean, ratio: number) {
  const min = Math.min(stacked ? 168 : 288, Math.floor(available * .45));
  const max = Math.max(min, available - (stacked ? 280 : 410));
  const size = Math.max(min, Math.min(max, Math.round(available * ratio)));
  return { min, max, size };
}

export interface TerminalBridge {
  send(id: number, action: 'ready' | 'read' | 'start' | 'input' | 'resize' | 'close' | 'hide' | 'float' | 'dock' | 'dispose', value?: string | number[]): void;
  listen(
    output: (id: number, text: string) => void,
    exit: (id: number) => void,
    location: (floating: boolean, cwd: string) => void,
  ): () => void;
}
