import { useEffect, useRef, useState } from 'react';
import type { SavedImage as Attachment } from '../core/types.ts';
import { api, Dialog } from './shared.tsx';

export function SavedImage({ image }: {image: Attachment}) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState(false);
  useEffect(() => {
    let current = true;
    api.image(image.id).then(src => { if (current) setUrl(src); }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [image.id]);
  if (!url || error) return <span>{error ? '图片读取失败' : '正在载入图片…'}</span>;

  return <PreviewImage src={url} name={image.name || '图片'} thumbnail="sent-image" onError={() => setError(true)}/>;
}

export function PreviewImage({ src, name, thumbnail: thumbnailClass, onError }: {src: string; name: string; thumbnail: string; onError?: () => void}) {
  const [view, setView] = useState<'fit' | 'original' | null>(null);
  const thumbnail = useRef<HTMLButtonElement>(null);
  function close() {
    setView(null);
    requestAnimationFrame(() => thumbnail.current?.focus({preventScroll: true}));
  }
  return <>
    <button type="button" className="image-thumbnail" ref={thumbnail} aria-label={'查看图片 · ' + name}
      aria-haspopup="dialog" onClick={() => setView('fit')}>
      <img className={thumbnailClass} src={src} alt={name} loading="lazy" onError={onError}/>
    </button>
    {view && <Dialog title={name} close={close}>
      <div className="image-preview" data-original={view === 'original' || undefined}
        role="region" aria-label="图片预览" tabIndex={view === 'original' ? 0 : undefined}>
        <img src={src} alt={name}/>
      </div>
      <footer className="image-preview-actions">
        <button type="button" className="btn small" onClick={() => setView(view === 'fit' ? 'original' : 'fit')}>
          {view === 'fit' ? '查看原始大小' : '适应窗口'}
        </button>
      </footer>
    </Dialog>}
  </>;
}
