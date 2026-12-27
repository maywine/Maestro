export function sendsMessage(key: Pick<KeyboardEvent, 'key'|'shiftKey'|'ctrlKey'|'metaKey'|'altKey'|'isComposing'|'keyCode'|'repeat'>, modifierRequired: boolean) {
  return key.key === 'Enter' && !key.isComposing && key.keyCode !== 229 && !key.repeat &&
    !key.shiftKey && !key.altKey && (!modifierRequired || key.ctrlKey || key.metaKey);
}
