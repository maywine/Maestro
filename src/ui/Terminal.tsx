import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { Columns2, Folder, Minus, PanelRightOpen, Plus, RotateCw, Rows2, SquareArrowOutUpRight, SquareTerminal, X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { initialLayout, maxSplits, maxTerminals, terminalCount, updateLayout } from '../core/terminalLayout.ts';
import type { TerminalAction, TerminalBridge, TerminalLayout } from '../core/terminalLayout.ts';
import '@xterm/xterm/css/xterm.css';
import './terminal.css';

declare const pty: TerminalBridge;

function Tool({ label, children, disabled, onClick }: {
  label: string; children: ReactNode; disabled?: boolean; onClick: () => void;
}) {
  return <button className="tool" aria-label={label} title={label} disabled={disabled} onClick={onClick}>{children}</button>;
}

function Pane({ id, active, terminals, select, ended, restart, close, split }: {
  id: number; active: boolean; terminals: RefObject<Map<number, Terminal>>;
  select: () => void; ended: boolean; restart: () => void; close: () => void; split: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current!;
    const term = new Terminal({
      fontFamily: '"MesloLGS NF", "MesloLGS Nerd Font Mono", "JetBrainsMono Nerd Font Mono", "CaskaydiaCove Nerd Font Mono", Menlo, Consolas, monospace',
      fontSize: 14, lineHeight: 1.15, scrollback: 5000, cursorBlink: true,
      theme: { background: '#191c27', foreground: '#eceef6', cursor: '#d0c5ff', selectionBackground: '#65559099' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    terminals.current.set(id, term);
    pty.send(id, 'start');
    term.onData(text => {
      while (text) {
        let end = Math.min(text.length, 32768);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
        pty.send(id, 'input', text.slice(0, end));
        text = text.slice(end);
      }
    });
    function resize() {
      if (element.clientWidth && element.clientHeight) fit.fit();
    }
    resize();
    pty.send(id, 'resize', [term.cols, term.rows]);
    term.onResize(({ cols, rows }) => pty.send(id, 'resize', [cols, rows]));
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => {
      observer.disconnect();
      terminals.current.delete(id);
      term.dispose();
      pty.send(id, 'close');
    };
  }, [id, terminals]);

  return <section className={'pane' + (active ? ' selected' : '')} onFocus={select} onPointerDown={select}>
    {split && <header className="pane-head">
      <span>分屏 {id}</span>
      <Tool label="关闭分屏" onClick={close}><X/></Tool>
    </header>}
    <div className="screen" ref={box}/>
    {ended && <div className="ended" role="status">终端已退出
      <button onClick={restart}><RotateCw/>重新启动</button>
    </div>}
  </section>;
}

function ConfirmClose({ count, confirm, cancel }: { count: number; confirm: () => void; cancel: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} aria-labelledby="close-title" onCancel={cancel}>
    <strong id="close-title">关闭{count > 1 ? '这 ' + count + ' 个终端' : '终端'}？</strong>
    <p>正在运行的命令可能会中断。</p>
    <div className="buttons"><button autoFocus onClick={cancel}>取消</button><button className="danger" onClick={confirm}>关闭终端</button></div>
  </dialog>;
}

function removePanes(layout: TerminalLayout, ids: number[]) {
  return ids.reduce((state, pane) => updateLayout(state, { type: 'remove', pane }), layout);
}

function terminalReducer(layout: TerminalLayout, action: TerminalAction | { type: 'close'; ids: number[] }) {
  return action.type === 'close' ? removePanes(layout, action.ids) : updateLayout(layout, action);
}

function Terminals() {
  const [layout, dispatch] = useReducer(terminalReducer, undefined, initialLayout);
  const terminals = useRef(new Map<number, Terminal>());
  const [exited, setExited] = useState(new Set<number>());
  const [location, setLocation] = useState({ floating: false, cwd: '' });
  const [closing, setClosing] = useState<number[]>();
  const selectedTab = useRef<HTMLButtonElement>(null);
  const navigating = useRef(false);
  const active = layout.tabs.find(tab => tab.id === layout.active)!;
  const full = terminalCount(layout) >= maxTerminals;
  const splitDisabled = full || active.panes.length >= maxSplits;
  const { floating, cwd } = location;

  useLayoutEffect(() => {
    const off = pty.listen(
      (id, text) => terminals.current.get(id)?.write(text, () => pty.send(id, 'read')),
      id => {
        if (terminals.current.has(id)) setExited(old => new Set(old).add(id));
      },
      (floating, cwd) => setLocation({ floating, cwd }),
    );
    pty.send(0, 'ready');
    return off;
  }, []);

  useLayoutEffect(() => {
    selectedTab.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    if (navigating.current) selectedTab.current?.focus();
    else terminals.current.get(active.selected)?.focus();
    navigating.current = false;
  }, [layout.active, active.selected, location]);


  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (closing || event.isComposing || !event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.code === 'Backquote' && !event.shiftKey && !floating) {
        event.preventDefault();
        event.stopPropagation();
        pty.send(0, 'hide');
      }
    }
    document.addEventListener('keydown', shortcut, true);
    return () => document.removeEventListener('keydown', shortcut, true);
  }, [closing, floating]);

  function select(pane: number) {
    dispatch({ type: 'select', pane });
  }
  function forget(ids: number[]) {
    setExited(old => new Set([...old].filter(id => !ids.includes(id))));
  }
  function remove(ids: number[]) {
    if (ids.length === terminalCount(layout)) {
      pty.send(0, 'dispose');
      return;
    }
    forget(ids);
    dispatch({ type: 'close', ids });
    setClosing(undefined);
  }
  function requestClose(ids: number[]) {
    if (ids.every(id => exited.has(id))) remove(ids);
    else setClosing(ids);
  }
  return <>
    <header className="toolbar">
      <div className="tabs" role="tablist" aria-label="终端标签页">
        {layout.tabs.map((tab, index) => <div key={tab.id} className={'tab' + (tab === active ? ' current' : '')}>
          <button role="tab" aria-selected={tab === active} aria-controls={'group-' + tab.id} id={'tab-' + tab.id}
            ref={tab === active ? selectedTab : undefined} tabIndex={tab === active ? 0 : -1}
            onClick={() => { select(tab.selected); terminals.current.get(tab.selected)?.focus(); }}
            onKeyDown={e => {
              if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
              e.preventDefault();
              const at = (index + (e.key === 'ArrowLeft' ? -1 : 1) + layout.tabs.length) % layout.tabs.length;
              navigating.current = at !== index;
              select(layout.tabs[at].selected);
            }}>
            <SquareTerminal/>终端 {tab.id}
          </button>
          <Tool label={'关闭标签页 ' + tab.id} onClick={() => requestClose(tab.panes)}><X/></Tool>
        </div>)}
      </div>
      <nav aria-label="终端操作">
        <Tool label={full ? '已达到 ' + maxTerminals + ' 个终端上限' : '新建终端标签页'} disabled={full} onClick={() => dispatch({ type: 'add' })}><Plus/></Tool>
        <Tool label="上下分屏" disabled={splitDisabled} onClick={() => dispatch({ type: 'split', direction: 'rows' })}><Rows2/></Tool>
        <Tool label="左右分屏" disabled={splitDisabled} onClick={() => dispatch({ type: 'split', direction: 'columns' })}><Columns2/></Tool>
        <i/>
        <Tool label={floating ? '移回会话' : '移到独立窗口'} onClick={() => pty.send(0, floating ? 'dock' : 'float')}>
          {floating ? <PanelRightOpen/> : <SquareArrowOutUpRight/>}
        </Tool>
        {!floating && <Tool label="收起终端（Ctrl + `）" onClick={() => pty.send(0, 'hide')}><Minus/></Tool>}
      </nav>
    </header>
    {layout.tabs.map(tab => <main key={tab.id} className={tab.direction} hidden={tab !== active}
      role="tabpanel" id={'group-' + tab.id} aria-labelledby={'tab-' + tab.id}>
      {tab.panes.map(id => <Pane key={id} id={id} terminals={terminals} split={tab.panes.length > 1}
        active={tab === active && tab.selected === id} select={() => select(id)} ended={exited.has(id)}
        restart={() => { forget([id]); dispatch({ type: 'restart', pane: id }); }}
        close={() => requestClose([id])}/>)}
    </main>)}
    <footer>
      <Folder/><span title={'启动目录 · ' + cwd}>{cwd}</span>
      {active.panes.length > 1 && <button className="rotate" onClick={() => dispatch({ type: 'rotate' })}>
        {active.direction === 'rows' ? <><Columns2/>左右排列</> : <><Rows2/>上下排列</>}
      </button>}
    </footer>
    {closing && <ConfirmClose count={closing.length} cancel={() => setClosing(undefined)} confirm={() => remove(closing)}/>}
  </>;
}

createRoot(document.getElementById('root')!).render(<Terminals/>);
