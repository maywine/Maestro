import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import { dockSize } from '../core/terminalLayout.ts';
import { api, explain, useRead } from './shared.tsx';

export function useTerminalPanel(id: string, cleaned: boolean, report: (message: string) => void) {
  const [mode, error] = useRead(refresh => api.onTerminalChange((changed, failure) => {
    if (changed !== id) return;
    if (failure) report(failure);
    refresh();
  }), () => api.terminalMode(id), [id]);
  useEffect(() => { if (error) report(error); }, [error, report]);
  const toggle = useCallback(() => {
    if (!cleaned) api.toggleTerminal(id).catch(e => report(explain(e)));
  }, [cleaned, id, report]);
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (e.code !== 'Backquote' || !e.ctrlKey || e.metaKey || e.altKey || e.shiftKey ||
        e.repeat || e.isComposing || e.defaultPrevented ||
        document.querySelector('dialog[open], :popover-open, [role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      toggle();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [toggle]);
  return { mode, toggle, visible: !cleaned && mode === 'docked' };
}

const ratioKey = 'maestro.terminal.ratio';
const defaultRatio = .4;

function savedRatio() {
  const ratio = Number(localStorage.getItem(ratioKey));
  return ratio > 0 && ratio < 1 ? ratio : defaultRatio;
}

export function TerminalDock({ id, report }: { id: string; report: (message: string) => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState({ available: 0, stacked: false });
  const [ratio, setRatio] = useState(savedRatio);
  const { available, stacked } = space;
  const { min, max, size } = dockSize(available, stacked, ratio);
  const clickTimer = useRef<number | undefined>(undefined);
  const drag = useRef<{ start: number; size: number; moved: boolean } | null>(null);

  useLayoutEffect(() => {
    const parent = panel.current!.parentElement!;
    const screen = surface.current!;
    const measure = () => {
      const vertical = parent.clientWidth < 710;
      setSpace({ available: (vertical ? parent.clientHeight : parent.clientWidth) - 9, stacked: vertical });
    };
    const position = () => {
      const { x, y, width, height } = screen.getBoundingClientRect();
      api.positionTerminal(id, width && height ? { x, y, width, height } : null).catch(e => report(explain(e)));
    };
    measure();
    const layout = new ResizeObserver(measure);
    const bounds = new ResizeObserver(position);
    layout.observe(parent);
    bounds.observe(screen);
    bounds.observe(parent);
    const off = api.onTerminalChange(changed => { if (changed === id) position(); });
    window.addEventListener('resize', position);
    return () => {
      window.clearTimeout(clickTimer.current);
      off();
      window.removeEventListener('resize', position);
      layout.disconnect();
      bounds.disconnect();
      api.positionTerminal(id, null).catch(() => {});
    };
  }, [id, report]);

  function adjust(value: number) {
    if (!available) return;
    const next = Math.max(min, Math.min(max, value)) / available;
    setRatio(next);
    localStorage.setItem(ratioKey, String(next));
  }

  function reset() {
    setRatio(defaultRatio);
    localStorage.removeItem(ratioKey);
  }

  function coordinate(event: PointerEvent) {
    return stacked ? event.clientY : event.clientX;
  }

  return <>
    <div className="dock-divider" role="separator" tabIndex={0} aria-label="调整终端大小"
      aria-orientation={stacked ? 'horizontal' : 'vertical'} aria-controls="session-terminal"
      aria-valuemin={min} aria-valuemax={max} aria-valuenow={size} aria-valuetext={size + ' 像素'}
      title="拖动或按方向键调整大小，单击切换尺寸，双击恢复默认"
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return;
        window.clearTimeout(clickTimer.current);
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { start: coordinate(event), size, moved: false };
      }}
      onPointerMove={event => {
        const from = drag.current;
        if (!from || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const delta = from.start - coordinate(event);
        if (!from.moved && Math.abs(delta) < 3) return;
        from.moved = true;
        adjust(from.size + delta);
      }}
      onPointerUp={event => {
        if (drag.current && !drag.current.moved && event.currentTarget.hasPointerCapture(event.pointerId)) {
          clickTimer.current = window.setTimeout(() => adjust(size >= max - 2 ? min : size + (max - min) / 4), 350);
        }
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onDoubleClick={() => { window.clearTimeout(clickTimer.current); reset(); }}
      onKeyDown={event => {
        window.clearTimeout(clickTimer.current);
        if (event.key === (stacked ? 'ArrowUp' : 'ArrowLeft')) adjust(size + 24);
        else if (event.key === (stacked ? 'ArrowDown' : 'ArrowRight')) adjust(size - 24);
        else if (event.key === 'Home') adjust(min);
        else if (event.key === 'End') adjust(max);
        else if (event.key === 'Enter') reset();
        else return;
        event.preventDefault();
      }}/>
    <div ref={panel} className={'terminal-side' + (stacked ? ' stacked' : '')} id="session-terminal"
      role="region" aria-label="会话终端" style={{ flexBasis: size }}>
      <div ref={surface} className="terminal-surface"/>
    </div>
  </>;
}
