import { useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { api, ErrorLine, explain } from './shared.tsx';

type Kind = 'project' | 'session';
type Placement = 'before' | 'after';
const labels = { project: '项目', session: '会话' };

function dropSide(event: DragEvent<HTMLElement>): Placement {
  const bounds = event.currentTarget.getBoundingClientRect();
  return event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after';
}

export function OrderToggle({ kind, active, toggle }: {kind: Kind; active: boolean; toggle: () => void}) {
  const title = '调整' + labels[kind] + '顺序';
  return <button type="button" aria-label={title} title={title} aria-pressed={active}
    onClick={toggle}><ArrowUpDown size={15}/></button>;
}

export function SidebarRows<T extends {id: string}>({ kind, items, currentId, arranging, title, select, children, action }: {
  kind: Kind; items: T[]; currentId?: string; arranging: boolean;
  title: (item: T) => string; select: (item: T) => void;
  children: (item: T) => ReactNode; action?: (item: T) => ReactNode;
}) {
  const [dragged, setDragged] = useState('');
  const [target, setTarget] = useState<{id: string; side: Placement} | null>(null);
  const [error, setError] = useState('');
  const focusAfterMove = useRef<{button: HTMLButtonElement; id: string; index: number} | null>(null);
  const movable = items.length > 1;
  const dragType = 'application/x-maestro-' + kind;
  const label = labels[kind];

  useLayoutEffect(() => {
    const pending = focusAfterMove.current;
    if (!pending || items[pending.index]?.id === pending.id) return;
    focusAfterMove.current = null;
    const { button } = pending;
    if (!button.isConnected || (document.activeElement !== button && document.activeElement !== document.body)) return;
    const control = button.disabled ? button.parentElement?.querySelector('button') : button;
    control?.focus();
    control?.scrollIntoView({ block: 'nearest' });
  }, [items]);

  function endDrag() {
    setDragged('');
    setTarget(null);
  }
  async function move(id: string, targetId: string, side: Placement, button?: HTMLButtonElement) {
    focusAfterMove.current = button && button === document.activeElement
      ? { button, id, index: items.findIndex(item => item.id === id) } : null;
    setError('');
    try {
      if (kind === 'project') await api.moveProject(id, targetId, side);
      else await api.moveSession(id, targetId, side);
    } catch (err) {
      focusAfterMove.current = null;
      setError(explain(err));
    }
  }
  return <>
    <ErrorLine>{error}</ErrorLine>
    {items.map((item, index) => <div key={item.id} className={'nav-row ' + kind + '-row'}
      data-drop-side={target?.id === item.id ? target.side : undefined}
      onDragOver={event => {
        if (!dragged || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        const side = dropSide(event);
        if (dragged === item.id) setTarget(null);
        else if (target?.id !== item.id || target.side !== side) setTarget({id: item.id, side});
      }}
      onDragLeave={event => {
        if (target?.id === item.id && !event.currentTarget.contains(event.relatedTarget as Node | null)) setTarget(null);
      }}
      onDrop={event => {
        if (!dragged || event.dataTransfer.getData(dragType) !== dragged) return;
        event.preventDefault();
        if (dragged !== item.id) void move(dragged, item.id, dropSide(event));
        endDrag();
      }}>
      <button className={kind + '-link' + (currentId === item.id ? ' selected' : '')}
        aria-current={currentId === item.id ? 'true' : undefined} draggable={movable}
        title={title(item) + (movable ? '（拖动调整顺序）' : '')}
        onDragStart={event => {
          event.dataTransfer.setData(dragType, item.id);
          event.dataTransfer.effectAllowed = 'move';
          setDragged(item.id);
        }}
        onDragEnd={endDrag} onClick={() => select(item)}>
        {children(item)}
      </button>
      {arranging && movable ? <>
        <button className="icon move-row" disabled={index === 0} aria-label={'上移' + label + ' · ' + title(item)}
          title={'上移' + label} onClick={e => move(item.id, items[index - 1].id, 'before', e.currentTarget)}><ArrowUp size={15}/></button>
        <button className="icon move-row" disabled={index === items.length - 1} aria-label={'下移' + label + ' · ' + title(item)}
          title={'下移' + label} onClick={e => move(item.id, items[index + 1].id, 'after', e.currentTarget)}><ArrowDown size={15}/></button>
      </> : action?.(item)}
    </div>)}
  </>;
}
