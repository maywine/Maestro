import type { TerminalBridge } from '../core/terminalLayout.ts';
const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');

contextBridge.exposeInMainWorld('pty', {
  send: (id, action, value) => ipcRenderer.send('pty', id, action, value),
  listen(output, exit, location) {
    const receive = (_: unknown, id: number, text: string) => output(id, text);
    const ended = (_: unknown, id: number) => exit(id);
    const moved = (_: unknown, floating: boolean, cwd: string) => location(floating, cwd);
    ipcRenderer.on('pty-output', receive);
    ipcRenderer.on('pty-exit', ended);
    ipcRenderer.on('pty-location', moved);
    return () => {
      ipcRenderer.off('pty-output', receive);
      ipcRenderer.off('pty-exit', ended);
      ipcRenderer.off('pty-location', moved);
    };
  },
} satisfies TerminalBridge);
