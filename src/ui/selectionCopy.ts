const controls = 'input, textarea, select, button, [contenteditable], dialog, summary';

export function selectedText(source: HTMLElement | null, previous?: Range) {
  const selection = source?.ownerDocument.getSelection();
  if (!source || !selection || selection.rangeCount !== 1 || selection.isCollapsed) return '';
  const range = selection.getRangeAt(0);
  if (!source.contains(range.commonAncestorContainer)) return '';
  if (previous && previous.startContainer === range.startContainer && previous.startOffset === range.startOffset &&
      previous.endContainer === range.endContainer && previous.endOffset === range.endOffset) return '';
  return selection.toString();
}

export function watchMessageSelection(feed: HTMLElement, copy: (text: string) => void) {
  const view = feed.ownerDocument.defaultView!;
  const events = new AbortController();
  const options = { signal: events.signal, capture: true };
  let gesture: { key: number | string; previous?: Range } | undefined;
  function begin(key: number | string, target: EventTarget | null) {
    if (!(target instanceof view.Element) || target.closest(controls)) return;
    const selection = feed.ownerDocument.getSelection();
    if (typeof key === 'number' && !target.closest('[data-message-id]')) return;
    if (typeof key === 'string' && !feed.contains(selection?.anchorNode ?? null)) return;
    const previous = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0).cloneRange() : undefined;
    gesture = { key, previous };
  }
  function cancel() { gesture = undefined; }
  function finish(key: number | string) {
    if (gesture?.key !== key) return;
    const { previous } = gesture;
    cancel();
    const text = selectedText(feed, previous);
    if (text.trim()) copy(text);
  }
  feed.addEventListener('pointerdown', event => {
    cancel();
    if (event.button === 0 && event.isPrimary) begin(event.pointerId, event.target);
  }, options);
  view.addEventListener('pointerup', event => finish(event.pointerId), options);
  view.addEventListener('pointercancel', cancel, options);
  view.addEventListener('blur', cancel, { signal: events.signal });
  view.addEventListener('keydown', event => {
    if (!gesture && event.shiftKey && /^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/.test(event.key))
      begin(event.key, event.target);
  }, options);
  view.addEventListener('keyup', event => finish(event.key), options);
  return () => events.abort();
}
