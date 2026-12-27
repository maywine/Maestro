import { useEffect, useRef, useState, type RefObject } from 'react';
import { Forward } from 'lucide-react';
import { Dialog } from './shared.tsx';
import { selectedText } from './selectionCopy.ts';

export function QuoteButton({ source, label, disabled, attach, share }: {
  source: RefObject<HTMLElement | null>;
  label: string;
  disabled?: boolean;
  share?: (text: string) => void;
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
    const original = source.current?.innerText || '';
    setExcerpt(original);
    setPicker({ text: original, attach });
  }
  function updateExcerpt(input: HTMLTextAreaElement) {
    const { value, selectionStart, selectionEnd } = input;
    setExcerpt(selectionStart === selectionEnd ? value : value.slice(selectionStart, selectionEnd));
  }
  return <>
    <button type="button" className="btn small quote-button" disabled={disabled}
      aria-label={'将' + label + '加入草稿'}
      onMouseDown={event => { if (selectedText(source.current)) event.preventDefault(); }}
      onClick={quote}>加入草稿</button>
    {share && <button type="button" className="icon share-quote" title="引用到另一位 Agent" aria-label={'将' + label + '引用到另一位 Agent'}
      onMouseDown={e => { if (selectedText(source.current)) e.preventDefault(); }}
      onClick={() => share(selectedText(source.current) || source.current?.innerText || '')}><Forward size={15}/></button>}
    {picker && <Dialog title={'引用' + label} close={() => setPicker(null)}>
      <label>编辑引用文字，或选中要加入的片段
        <textarea ref={field} className="quote-picker" defaultValue={picker.text}
          onChange={event => updateExcerpt(event.currentTarget)}
          onSelect={event => updateExcerpt(event.currentTarget)}/>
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
