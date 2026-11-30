import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { checkFiles, namePasted } from '../../components/Files';
import { fileSize } from '../../components/ui';
import { both, tip } from '../../i18n';

/** At most this many files wait in one conversation, as on the form. */
export const MAX_STAGED = 20;

/**
 * Files staged in the chat (RT-0472): taken from paste, drop or the paperclip, kept until the request is created (or
 * an own request gets them), and shown as small chips above the input. The page stays a chat: no drop box, no extra
 * panel; dragging over the conversation only outlines it.
 */
export function useStagedFiles(extensions: string[], maxBytes: number) {
  const [files, setFiles] = useState<File[]>([]);
  const [problem, setProblem] = useState('');
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);

  const add = (incoming: File[]) => {
    if (incoming.length === 0) return;
    const { accepted, rejected } = checkFiles(incoming, extensions, maxBytes);
    const room = MAX_STAGED - files.length;
    if (accepted.length > room) rejected.push(`chỉ giữ tối đa ${MAX_STAGED} tệp`);
    setProblem(rejected.join(' · '));
    if (accepted.length && room > 0) setFiles((list) => [...list, ...accepted.slice(0, room)]);
  };

  const remove = (file: File) => { setFiles((list) => list.filter((f) => f !== file)); setProblem(''); };
  const clear = () => { setFiles([]); setProblem(''); };

  /**
   * Pasting files anywhere on the page (a screenshot, files copied in Finder/Explorer) stages them; pasting text stays
   * plain text. Re-subscribed each render so it always sees the current list, as FilePicker does.
   */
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

  const hasFiles = (event: DragEvent) => [...event.dataTransfer.types].includes('Files');
  const dropZone = {
    onDragEnter: (event: DragEvent) => { if (!hasFiles(event)) return; event.preventDefault(); depth.current += 1; setDragging(true); },
    onDragOver: (event: DragEvent) => { if (hasFiles(event)) event.preventDefault(); },
    onDragLeave: () => { depth.current = Math.max(0, depth.current - 1); if (depth.current === 0) setDragging(false); },
    onDrop: (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth.current = 0;
      setDragging(false);
      add([...event.dataTransfer.files]);
    },
  };

  return { files, problem, dragging, add, remove, clear, dropZone };
}

/** The paperclip: opens the device's own file picker (on a phone: photos, camera, files). */
export function ClipButton({ extensions, onPick, disabled }: { extensions: string[]; onPick: (files: File[]) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className="chat-clip" onClick={() => input.current?.click()} disabled={disabled}
        aria-label={both('chat.attach')} title={`${tip('chat.attach')} — ${tip('chat.attachHint')}`}>
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="m21.4 11.1-8.5 8.5a5.5 5.5 0 0 1-7.8-7.8l8.5-8.5a3.7 3.7 0 0 1 5.2 5.2l-8.5 8.5a1.8 1.8 0 0 1-2.6-2.6l7.8-7.8" />
        </svg>
      </button>
      <input ref={input} type="file" multiple hidden accept={extensions.map((e) => `.${e}`).join(',')}
        onChange={(event) => { onPick([...(event.target.files ?? [])]); event.target.value = ''; }} />
    </>
  );
}

const ext = (name: string): string => name.split('.').pop()?.toLowerCase() ?? '';

/** Small chips: a thumbnail for pictures, the extension otherwise, the name, and a remove cross. */
export function FileChips({ files, onRemove, label }: { files: File[]; onRemove?: (file: File) => void; label: string }) {
  const previews = useMemo(() => files.map((file) => (file.type.startsWith('image/') ? URL.createObjectURL(file) : null)), [files]);
  useEffect(() => () => previews.forEach((url) => url && URL.revokeObjectURL(url)), [previews]);
  if (files.length === 0) return null;
  return (
    <ul className="chat-chips" aria-label={label}>
      {files.map((file, i) => (
        <li className="chat-chip" key={`${file.name}-${file.size}-${i}`} title={`${file.name} · ${fileSize(file.size)}`}>
          {previews[i] ? <img src={previews[i]!} alt="" /> : <span className="chat-chip-ext" aria-hidden="true">{ext(file.name).slice(0, 4)}</span>}
          <span className="chat-chip-name">{file.name}</span>
          {onRemove && (
            <button type="button" className="chat-chip-x" onClick={() => onRemove(file)} aria-label={both('wiz.drop', { name: file.name })}>×</button>
          )}
        </li>
      ))}
    </ul>
  );
}
