import { useEffect, useRef, useState } from 'react';
import type { SavedImage as Attachment } from '../core/types.ts';
import { api, Dialog } from './shared.tsx';

export function SavedImage({ image }: {image: Attachment}) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState(false);
  const [view, setView] = useState<'fit' | 'original' | null>(null);
  const thumbnail = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let current = true;
    api.image(image.id).then(src => { if (current) setUrl(src); }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [image.id]);
  if (!url || error) return <span>{error ? '图片读取失败' : '正在载入图片…'}</span>;

  const name = image.name || '图片';
  function close() {
    setView(null);
    requestAnimationFrame(() => thumbnail.current?.focus({preventScroll: true}));
  }
  return <>
    <button type="button" className="image-thumbnail" ref={thumbnail} aria-label={'查看图片 · ' + name}
      aria-haspopup="dialog" onClick={() => setView('fit')}>
      <img className="sent-image" src={url} alt={name} loading="lazy" onError={() => setError(true)}/>
    </button>
    {view && <Dialog title={name} close={close}>
      <div className="image-preview" data-original={view === 'original' || undefined}
        role="region" aria-label="图片预览" tabIndex={view === 'original' ? 0 : undefined}>
        <img src={url} alt={name}/>
      </div>
      <footer className="image-preview-actions">
        <button type="button" className="btn small" onClick={() => setView(view === 'fit' ? 'original' : 'fit')}>
          {view === 'fit' ? '查看原始大小' : '适应窗口'}
        </button>
      </footer>
    </Dialog>}
  </>;
}
