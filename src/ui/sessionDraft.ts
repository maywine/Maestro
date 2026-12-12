import { readDraftImages, type DraftImage } from './draftImages.ts';
import { useEffect, useSyncExternalStore } from 'react';

type AttachmentAction = '' | 'images' | 'files';
export interface Draft { text: string; images: DraftImage[]; files: string[] }
interface StoredDraft extends Draft { review: string }
interface Snapshot { draft: Draft | null; review: string; savedImages: DraftImage[]; error: string; preparing: AttachmentAction; attachmentError: string }
export const emptyDraft: Draft = { text: '', images: [], files: [] };
const sessions = new Map<string, ReturnType<typeof sessionDraft>>();
const pendingDrafts = new Map<string, StoredDraft>();
let opening: Promise<IDBDatabase> | null;

function recoveryKey(id: string) { return 'maestro.draft-recovery.' + id; }

window.addEventListener('pagehide', () => {
  for (const [id, draft] of pendingDrafts) {
    const edits = { text: draft.text, keys: draft.images.map(image => image.key), files: draft.files, review: draft.review };
    try { localStorage.setItem(recoveryKey(id), JSON.stringify(edits)); } catch {}
  }
});

function openDatabase() {
  if (!opening) {
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('maestro.drafts', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('parts');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => { opening = null; throw error; });
  }
  return opening;
}

function sessionDraft(id: string, handoff: boolean) {
  let savedImages: DraftImage[] = [];
  let pendingImages: File[] = [];
  let preparing: AttachmentAction = '', attachmentError = '';
  let snapshot: Snapshot = { draft: null, review: '', savedImages, error: '', preparing, attachmentError };
  let database: IDBDatabase, loading = false, discarded = false;
  const listeners = new Set<() => void>();
  function publish(draft: Draft | null, error: string, review = snapshot.review) {
    snapshot = { draft, review, savedImages, error, preparing, attachmentError };
    for (const listener of listeners) listener();
  }
  async function load() {
    if (discarded || loading || snapshot.draft) return;
    loading = true;
    try {
      database = await openDatabase();
      if (discarded) return;
      const seed = handoff ? await window.maestro.handoffDraft(id) : '';
      if (discarded) return;
      const tx = database.transaction('parts');
      const store = tx.objectStore('parts');
      const text = store.get([id, 'text']), images = store.get([id, 'images']);
      const review = store.get([id, 'review']);
      const files = store.get([id, 'files']);
      tx.oncomplete = () => {
        if (discarded) return;
        loading = false;
        savedImages = images.result ?? [];
        let edits;
        try { edits = JSON.parse(localStorage.getItem(recoveryKey(id)) || 'null'); } catch {}
        if (typeof edits?.text === 'string' && Array.isArray(edits.keys)) {
          savedImages = savedImages.filter(image => edits.keys.includes(image.key));
          const restored = { text: edits.text, images: savedImages, files: edits.files ?? files.result ?? [] };
          const restoredReview = typeof edits.review === 'string' ? edits.review : review.result ?? '';
          publish(restored, '', restoredReview);
          persist({ ...restored, review: restoredReview }, null);
        } else publish({ text: text.result ?? seed, images: savedImages, files: files.result ?? [] }, '', review.result ?? '');
      };
      tx.onabort = readFailed;
    } catch { readFailed(); }
  }
  function readFailed() {
    loading = false;
    publish(null, '无法读取本机草稿。');
  }
  function persist(draft: StoredDraft, previous: StoredDraft | null) {
    if (discarded) return;
    pendingDrafts.set(id, draft);
    const failed = () => publish(snapshot.draft, '草稿未保存到本机。');
    try {
      const tx = database.transaction('parts', 'readwrite');
      const store = tx.objectStore('parts');
      for (const part of ['text', 'images', 'files', 'review'] as const) {
        if (draft[part] === previous?.[part]) continue;
        const key = [id, part];
        if (draft[part].length || (handoff && part === 'text')) store.put(draft[part], key);
        else store.delete(key);
      }
      tx.onabort = failed;
      tx.oncomplete = () => {
        if (pendingDrafts.get(id) === draft) {
          pendingDrafts.delete(id);
          try { localStorage.removeItem(recoveryKey(id)); } catch {}
        }
        if (draft.images === snapshot.draft?.images && draft.images !== previous?.images) {
          savedImages = draft.images;
          publish(snapshot.draft, previous ? snapshot.error : '');
        } else if (!previous && snapshot.error) publish(snapshot.draft, '');
      };
      tx.commit();
    } catch { failed(); }
  }
  function change(update: (previous: Draft) => Draft, review = snapshot.review) {
    const previous = snapshot.draft;
    if (discarded || !previous) return;
    const draft = update(previous);
    const previousReview = snapshot.review;
    if (draft === previous && review === previousReview) return;
    if (draft === emptyDraft) attachmentError = '';
    const error = snapshot.error;
    publish(draft, error, review);
    persist({ ...draft, review }, error ? null : { ...previous, review: previousReview });
  }
  async function prepareAttachments(action: 'images' | 'files', prepare: () => Promise<string[]>) {
    if (discarded || preparing || !snapshot.draft) return;
    preparing = action;
    attachmentError = '';
    publish(snapshot.draft, snapshot.error);
    try {
      attachmentError = (await prepare()).join('\n');
    } catch (error) {
      attachmentError = error instanceof Error ? error.message : String(error);
    } finally {
      preparing = '';
      if (!discarded) publish(snapshot.draft, snapshot.error);
    }
  }
  return {
    load,
    addImages(files: File[]) {
      if (!files.length || discarded || !snapshot.draft || preparing === 'files') return;
      pendingImages = pendingImages.concat(files);
      if (preparing === 'images') return;
      return prepareAttachments('images', async () => {
        const skipped: string[] = [];
        while (!discarded && snapshot.draft && pendingImages.length) {
          const batch = pendingImages;
          pendingImages = [];
          const { images, errors } = await readDraftImages(batch, snapshot.draft.images);
          if (images.length) change(old => ({ ...old, images: [...old.images, ...images] }));
          for (const error of errors) skipped.push(error);
        }
        return skipped;
      });
    },
    uploadFiles() {
      return prepareAttachments('files', async () => {
        const { paths, errors } = await window.maestro.uploadFiles(id);
        if (paths.length) change(old => ({ ...old, files: [...old.files, ...paths] }));
        return errors;
      });
    },
    discard() { discarded = true; },
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    snapshot: () => snapshot,
    change,
    changeReview(update: (review: string) => string) {
      change(draft => draft, update(snapshot.review));
    },
    retry() {
      if (snapshot.draft) persist({ ...snapshot.draft, review: snapshot.review }, null);
      else load();
    },
  };
}

export async function clearSessionDrafts(ids: string[]) {
  const prefixes = ids.map(id => JSON.stringify(['answer', id]).slice(0, -1) + ',');
  const matches = (key: unknown) => typeof key === 'string' && (ids.includes(key) || prefixes.some(prefix => key.startsWith(prefix)));
  for (const [key, record] of sessions) {
    if (!matches(key)) continue;
    record.discard();
    sessions.delete(key);
    pendingDrafts.delete(key);
  }
  const database = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = database.transaction('parts', 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    const store = tx.objectStore('parts');
    const scan = store.openKeyCursor();
    scan.onsuccess = () => {
      const cursor = scan.result;
      if (!cursor) return;
      if (Array.isArray(cursor.key) && matches(cursor.key[0])) store.delete(cursor.primaryKey);
      cursor.continue();
    };
  });
  const prefix = recoveryKey('');
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(prefix) && matches(key.slice(prefix.length))) localStorage.removeItem(key);
  }
}

export function useSessionDraft(id: string, handoff = false) {
  if (!sessions.has(id)) sessions.set(id, sessionDraft(id, handoff));
  const record = sessions.get(id)!;
  const snapshot = useSyncExternalStore(record.subscribe, record.snapshot);
  useEffect(() => { record.load(); }, [record]);
  return { ...snapshot, change: record.change, changeReview: record.changeReview, retry: record.retry, uploadFiles: record.uploadFiles, addImages: record.addImages };
}
