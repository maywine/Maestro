import type { WorkspaceIndex } from '../core/types.ts';
import { useLayoutEffect, useRef, useState } from 'react';

const key = 'maestro.selection';
type Selection = { projectId?: string; sessionId?: string | null; byProject?: Record<string, string | null> };
function restore(): Selection {
  try { return JSON.parse(localStorage.getItem(key) || 'null') || {}; } catch { return {}; }
}

export function useWorkspaceSelection(index: WorkspaceIndex | null) {
  const [selection, setSelection] = useState(restore);
  const pending = useRef<Selection | null>(null);
  const projects = index?.projects ?? [];
  const sessions = index?.sessions ?? [];
  const project = projects.find(p => p.id === selection.projectId) || projects[0];
  const projectSessions = sessions.filter(s => s.projectId === project?.id);
  const selectedId = project && (project.id === selection.projectId ? selection.sessionId : selection.byProject?.[project.id]);
  const session = projectSessions.find(s => s.id === selectedId) || projectSessions[0];

  function remember(projectId: string, sessionId: string | null) {
    const byProject = Object.fromEntries(projects.map(p => [p.id, selection.byProject?.[p.id] ?? null]));
    byProject[projectId] = sessionId;
    const next = { projectId, sessionId, byProject };
    setSelection(next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch {}
  }

  function select(projectId: string, requestedId?: string | null) {
    const candidates = sessions.filter(s => s.projectId === projectId);
    const previous = selection.byProject?.[projectId];
    const sessionId = requestedId ?? (candidates.find(s => s.id === previous) || candidates[0])?.id ?? null;
    pending.current = { projectId, sessionId };
    remember(projectId, sessionId);
  }

  const waiting = pending.current && (project?.id !== pending.current.projectId ||
    (pending.current.sessionId && session?.id !== pending.current.sessionId));
  useLayoutEffect(() => {
    if (!index || waiting) return;
    pending.current = null;
    if (!project) {
      if (selection.projectId) {
        setSelection({});
        try { localStorage.removeItem(key); } catch {}
      }
      return;
    }
    const sessionId = session?.id ?? null;
    if (selection.projectId !== project.id || selection.sessionId !== sessionId ||
        selection.byProject?.[project.id] !== sessionId) remember(project.id, sessionId);
  }, [index, project?.id, session?.id, selection, waiting]);

  return { projects, sessions, project, projectSessions, session, select, waiting };
}
