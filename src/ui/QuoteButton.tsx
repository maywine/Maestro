import { useEffect, useRef, useState, type RefObject } from 'react';
import { Dialog } from './shared.tsx';

function selectedText(source: HTMLElement | null) {
  const selection = window.getSelection();
  if (!source || !selection || selection.rangeCount !== 1 || selection.isCollapsed) return '';
  const range = selection.getRangeAt(0);
  return source.contains(range.commonAncestorContainer) ? selection.toString() : '';
}

export function QuoteButton({ source, label, disabled, attach }: {
  source: RefObject<HTMLElement | null>;
  label: string;
  disabled?: boolean;
  attach: (text: string) => void;
}) {
  const [picker, setPicker] = useState<{ text: string; attach: (text: string) => void } | null>(null);
  const [excerpt, setExcerpt] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (picker) field.current?.focus();
  }, [picker]);
  function quote() {
    const text = selectedText(source.current);
    if (text.trim()) {
      attach(text);
      return;
    }
    setExcerpt('');
    setPicker({ text: source.current?.innerText || '', attach });
  }
  return <>
    <button type="button" className="btn small quote-button" disabled={disabled}
      aria-label={'将' + label + '加入草稿'}
      onMouseDown={event => { if (selectedText(source.current)) event.preventDefault(); }}
      onClick={quote}>加入草稿</button>
    {picker && <Dialog title={'引用' + label} close={() => setPicker(null)}>
      <label>选择要加入草稿的文字
        <textarea ref={field} aria-readonly="true" className="quote-picker" value={picker.text}
          onBeforeInput={event => event.preventDefault()} onChange={() => setExcerpt('')}
          onSelect={event => {
            const input = event.currentTarget;
            setExcerpt(picker.text.slice(input.selectionStart, input.selectionEnd));
          }}/>
      </label>
      <footer className="form-actions end">
        <button type="button" className="btn primary" disabled={!excerpt.trim()} onClick={() => {
          setPicker(null);
          picker.attach(excerpt);
        }}>加入草稿</button>
      </footer>
    </Dialog>}
  </>;
}
