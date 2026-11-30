import { useEffect, useSyncExternalStore } from 'react';

export const emptyDraft = { text: '', images: [] };
const sessions = new Map();
const pendingDrafts = new Map();
let opening;

function recoveryKey(id) { return 'maestro.draft-recovery.' + id; }

window.addEventListener('pagehide', () => {
  for (const [id, draft] of pendingDrafts) {
    const edits = { text: draft.text, keys: draft.images.map(image => image.key) };
    try { localStorage.setItem(recoveryKey(id), JSON.stringify(edits)); } catch {}
  }
});

function openDatabase() {
  if (!opening) {
    opening = new Promise((resolve, reject) => {
      const request = indexedDB.open('maestro.drafts', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('parts');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => { opening = null; throw error; });
  }
  return opening;
}

function sessionDraft(id) {
  let savedImages = [];
  let snapshot = { draft: null, savedImages, error: '' };
  let database, loading = false;
  const listeners = new Set();
  function publish(draft, error) {
    snapshot = { draft, savedImages, error };
    for (const listener of listeners) listener();
  }
  async function load() {
    if (loading || snapshot.draft) return;
    loading = true;
    try {
      database = await openDatabase();
      const tx = database.transaction('parts');
      const store = tx.objectStore('parts');
      const text = store.get([id, 'text']), images = store.get([id, 'images']);
      tx.oncomplete = () => {
        loading = false;
        savedImages = images.result ?? [];
        let edits;
        try { edits = JSON.parse(localStorage.getItem(recoveryKey(id))); } catch {}
        if (typeof edits?.text === 'string' && Array.isArray(edits.keys)) {
          savedImages = savedImages.filter(image => edits.keys.includes(image.key));
          const restored = { text: edits.text, images: savedImages };
          publish(restored, '');
          persist(restored, null);
        } else publish({ text: text.result ?? '', images: savedImages }, '');
      };
      tx.onabort = readFailed;
    } catch { readFailed(); }
  }
  function readFailed() {
    loading = false;
    publish(null, '无法读取本机草稿。');
  }
  function persist(draft, previous) {
    pendingDrafts.set(id, draft);
    const failed = () => publish(snapshot.draft, '草稿未保存到本机。');
    try {
      const tx = database.transaction('parts', 'readwrite');
      const store = tx.objectStore('parts');
      for (const part of ['text', 'images']) {
        if (draft[part] === previous?.[part]) continue;
        const key = [id, part];
        if (draft[part].length) store.put(draft[part], key);
        else store.delete(key);
      }
      tx.onabort = failed;
      tx.oncomplete = () => {
        if (pendingDrafts.get(id) === draft) {
          pendingDrafts.delete(id);
          try { localStorage.removeItem(recoveryKey(id)); } catch {}
        }
        if (draft.images === snapshot.draft.images && draft.images !== previous?.images) {
          savedImages = draft.images;
          publish(snapshot.draft, previous ? snapshot.error : '');
        } else if (!previous && snapshot.error) publish(snapshot.draft, '');
      };
      tx.commit();
    } catch { failed(); }
  }
  return {
    load,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    snapshot: () => snapshot,
    change(update) {
      const previous = snapshot.draft;
      if (!previous) return;
      const draft = update(previous);
      if (draft === previous) return;
      const error = snapshot.error;
      publish(draft, error);
      persist(draft, error ? null : previous);
    },
    retry() {
      if (snapshot.draft) persist(snapshot.draft, null);
      else load();
    },
  };
}

export function useSessionDraft(id) {
  if (!sessions.has(id)) sessions.set(id, sessionDraft(id));
  const record = sessions.get(id);
  const snapshot = useSyncExternalStore(record.subscribe, record.snapshot);
  useEffect(() => { record.load(); }, [record]);
  return { ...snapshot, change: record.change, retry: record.retry };
}
