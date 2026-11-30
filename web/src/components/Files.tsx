import { useEffect, useMemo, useRef, useState } from 'react';
import type { AttachmentDto } from '@shared';
import { fileUrl } from '../api';
import { fileSize } from './ui';
import { Bi } from '../i18n/Bi';

const ext = (name: string): string => name.split('.').pop()?.toLowerCase() ?? '';

/** Splits picked files into the ones the server will take and a reason for each one it will not. */
export function checkFiles(incoming: File[], extensions: string[], maxBytes: number): { accepted: File[]; rejected: string[] } {
  const rejected: string[] = [];
  const accepted = incoming.filter((file) => {
    if (!extensions.includes(ext(file.name))) { rejected.push(`${file.name}: loại tệp không được hỗ trợ`); return false; }
    if (file.size > maxBytes) { rejected.push(`${file.name}: lớn hơn ${fileSize(maxBytes)}`); return false; }
    return true;
  });
  return { accepted, rejected };
}

/** A pasted screenshot arrives as "image.png"; give each one a dated name so several pastes stay apart. */
export function namePasted(pasted: File[]): File[] {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return pasted.map((file, i) => (file.name === 'image.png' ? new File([file], `anh-chup-${stamp}-${i + 1}.png`, { type: file.type }) : file));
}

/** Picks files by click, drop or paste (screenshots), and keeps the chosen list until the parent sends them. */
export function FilePicker(props: {
  files: File[]; onChange: (files: File[]) => void; maxBytes: number; extensions: string[]; compact?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [problem, setProblem] = useState('');
  const { files, onChange, maxBytes, extensions } = props;

  const add = (incoming: File[]) => {
    const { accepted, rejected } = checkFiles(incoming, extensions, maxBytes);
    setProblem(rejected.join(' · '));
    if (accepted.length) onChange([...files, ...accepted].slice(0, 20));
  };

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const pasted = [...(event.clipboardData?.files ?? [])];
      if (pasted.length === 0) return;
      event.preventDefault();
      add(namePasted(pasted));
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  });

  const previews = useMemo(() => files.map((file) => (file.type.startsWith('image/') ? URL.createObjectURL(file) : null)), [files]);
  useEffect(() => () => previews.forEach((url) => url && URL.revokeObjectURL(url)), [previews]);

  return (
    <div className="stack-s">
      <div
        className={`drop${over ? ' over' : ''}`} role="button" tabIndex={0}
        onClick={() => input.current?.click()}
        onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); input.current?.click(); } }}
        onDragOver={(event) => { event.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={(event) => { event.preventDefault(); setOver(false); add([...event.dataTransfer.files]); }}
      >
        <b><Bi k="files.drop" /></b><Bi k="files.pick" />{props.compact ? '' : <Bi k="files.paste" />}
        <div className="hint"><Bi k="files.kinds" vars={{ max: fileSize(maxBytes) }} /></div>
        <input
          ref={input} type="file" multiple hidden accept={extensions.map((e) => `.${e}`).join(',')}
          onChange={(event) => { add([...(event.target.files ?? [])]); event.target.value = ''; }}
        />
      </div>
      {problem && <div className="err" role="alert">{problem}</div>}
      {files.length > 0 && (
        <div className="files">
          {files.map((file, i) => (
            <div className="file" key={`${file.name}-${i}`}>
              {previews[i] ? <img className="thumb" src={previews[i]!} alt="" /> : <span className="thumb">{ext(file.name)}</span>}
              <div className="grow"><div className="name">{file.name}</div><div className="hint">{fileSize(file.size)}</div></div>
              <button type="button" className="btn ghost sm" onClick={() => onChange(files.filter((_, j) => j !== i))}><Bi k="btn.remove" /></button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** A long set of pictures shows this many tiles; the last visible one carries "+N" (never "+1": that just shows it). */
const GALLERY_SHOWN = 6;

/**
 * Picture tiles. A plain click opens the in-page viewer (LightboxHost) with every picture of this gallery, folded ones
 * included; the links keep their href so Ctrl/Cmd-click still opens a new tab.
 */
function Gallery({ images }: { images: AttachmentDto[] }) {
  const [expanded, setExpanded] = useState(false);
  const long = images.length > GALLERY_SHOWN + 1;
  const hiddenFrom = long && !expanded ? GALLERY_SHOWN : images.length;
  return (
    <div className="stack-s">
      <div className="gallery">
        {images.map((file, i) => {
          const more = hiddenFrom < images.length && i === hiddenFrom - 1 ? images.length - hiddenFrom : 0;
          return (
            <a
              className={`shot${more ? ' more' : ''}`} key={file.id} href={fileUrl(file.id)} target="_blank" rel="noreferrer"
              title={file.filename} data-name={file.filename} data-download={fileUrl(file.id, true)} hidden={i >= hiddenFrom}
              aria-label={more ? `${file.filename}, còn ${more} ảnh nữa` : undefined}
            >
              <span className="shot-frame">
                <img src={fileUrl(file.id)} alt={file.filename} loading="lazy" />
                {more > 0 && <span className="shot-more" aria-hidden="true">+{more}</span>}
              </span>
              <span className="shot-name">{file.filename}</span>
            </a>
          );
        })}
      </div>
      {long && (
        <button type="button" className="btn ghost sm gallery-toggle" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
          {expanded ? <Bi k="files.collapse" /> : <Bi k="files.showAll" vars={{ n: images.length }} />}
        </button>
      )}
    </div>
  );
}

/** Stored attachments: images as a gallery, everything else as download rows. */
export function FileList({ files, onRemove }: { files: AttachmentDto[]; onRemove?: (file: AttachmentDto) => void }) {
  if (files.length === 0) return null;
  const images = files.filter((file) => file.content_type.startsWith('image/'));
  // Browsers play mp4/webm in place; a .mov or anything else stays a download.
  const videos = files.filter((file) => file.content_type === 'video/mp4' || file.content_type === 'video/webm');
  const others = files.filter((file) => !file.content_type.startsWith('image/') && !videos.includes(file));
  return (
    <div className="stack-s">
      {images.length > 0 && <Gallery images={images} />}
      {videos.map((file) => (
        <figure className="clip" key={file.id}>
          <video src={fileUrl(file.id)} controls preload="metadata" aria-label={file.filename} />
          <figcaption className="hint"><a href={fileUrl(file.id, true)}>{file.filename}</a> · {fileSize(file.size)}</figcaption>
        </figure>
      ))}
      {others.length > 0 && (
        <div className="files">
          {others.map((file) => (
            <div className="file" key={file.id}>
              <span className="thumb">{ext(file.filename)}</span>
              <div className="grow">
                <a className="name" href={fileUrl(file.id, true)} style={{ display: 'block' }}>{file.filename}</a>
                <div className="hint">{fileSize(file.size)}</div>
              </div>
              <a className="btn ghost sm" href={fileUrl(file.id, true)}><Bi k="btn.download" /></a>
              {onRemove && <button type="button" className="btn ghost sm" onClick={() => onRemove(file)}><Bi k="btn.delete" /></button>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
