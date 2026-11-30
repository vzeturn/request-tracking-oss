import { Image } from '@tiptap/extension-image';
import { Placeholder } from '@tiptap/extensions';
import { Markdown } from '@tiptap/markdown';
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import { StarterKit } from '@tiptap/starter-kit';
import { useRef, useState } from 'react';
import { refName, type ResolveImage } from './refs';
import './rich.css';
import { Bi } from '../../i18n/Bi';
import { both, tip } from '../../i18n';

export interface RichEditorProps {
  id?: string;
  value: string;
  onChange: (markdown: string) => void;
  placeholder?: string;
  /**
   * Takes pasted, dropped or picked pictures and returns the `att:` reference of each one accepted, in order. The
   * resolver must know the new references by the time this returns, since the picture is drawn right after.
   */
  onImages: (files: File[]) => string[];
  resolve: ResolveImage;
}

/** An image node whose stored source is the `att:` reference, shown through the current resolver. */
function attachmentImage(resolve: { current: ResolveImage }) {
  return Image.extend({
    parseHTML() {
      // Only our own pictures: a picture copied from a web page or Word points somewhere we must not load from.
      return [{ tag: 'img[src]', getAttrs: (node) => (refName((node as HTMLElement).getAttribute('src') ?? '') !== null ? null : false) }];
    },
    renderHTML({ HTMLAttributes }) {
      const src = String(HTMLAttributes.src ?? '');
      return ['img', { ...HTMLAttributes, src: resolve.current(src) ?? '', 'data-ref': src }];
    },
  }).configure({ inline: false, allowBase64: false });
}

const imagesIn = (data: DataTransfer | null): File[] => [...(data?.files ?? [])].filter((file) => file.type.startsWith('image/'));

export default function RichEditor({ id, value, onChange, placeholder, onImages, resolve }: RichEditorProps) {
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;
  const imagesRef = useRef(onImages);
  imagesRef.current = onImages;
  const changeRef = useRef(onChange);
  changeRef.current = onChange;

  const insert = (editor: Editor, files: File[], at?: number) => {
    const refs = imagesRef.current(files);
    if (!refs.length) return;
    const chain = editor.chain().focus();
    if (at !== undefined) chain.setTextSelection(at);
    chain.insertContent(refs.map((src) => ({ type: 'image', attrs: { src, alt: '' } }))).run();
  };

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        underline: false, heading: { levels: [2, 3] },
        link: { openOnClick: false, autolink: true, linkOnPaste: true, protocols: ['http', 'https', 'mailto'], HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' } },
      }),
      attachmentImage(resolveRef),
      Placeholder.configure({ placeholder: placeholder ?? '' }),
      Markdown.configure({ markedOptions: { gfm: true, breaks: true } }),
    ],
    content: value,
    contentType: 'markdown',
    editorProps: {
      attributes: { class: 'rich-body', ...(id ? { id } : {}), role: 'textbox', 'aria-multiline': 'true', 'aria-label': both('aria.description') },
      handlePaste: (_view, event) => {
        const files = imagesIn(event.clipboardData);
        // A screenshot carries only the picture; copied text (Word, web) carries its words, which matter more.
        const hasText = (event.clipboardData?.getData('text/plain') ?? '').trim() !== '';
        if (!files.length || hasText || !editorRef.current) return false;
        event.preventDefault();
        insert(editorRef.current, files);
        return true;
      },
      handleDrop: (view, event) => {
        const files = imagesIn(event.dataTransfer);
        if (!files.length || !editorRef.current) return false;
        event.preventDefault();
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        insert(editorRef.current, files, at);
        return true;
      },
    },
    onUpdate: ({ editor: current }) => changeRef.current(current.getMarkdown()),
  });
  const editorRef = useRef<Editor | null>(null);
  editorRef.current = editor;

  if (!editor) return null;
  return (
    <div className="rich">
      <Toolbar editor={editor} onPick={(files) => insert(editor, files)} />
      <EditorContent editor={editor} className="rich-scroll" />
    </div>
  );
}

function Toolbar({ editor, onPick }: { editor: Editor; onPick: (files: File[]) => void }) {
  const on = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'), italic: e.isActive('italic'), strike: e.isActive('strike'), code: e.isActive('code'),
      h2: e.isActive('heading', { level: 2 }), h3: e.isActive('heading', { level: 3 }),
      bullet: e.isActive('bulletList'), ordered: e.isActive('orderedList'), quote: e.isActive('blockquote'),
      link: e.isActive('link'), href: String(e.getAttributes('link').href ?? ''),
    }),
  });
  const picker = useRef<HTMLInputElement>(null);
  const [linking, setLinking] = useState<string | null>(null);
  const tools: { key: string; label: string; tip: string; active: boolean; act: () => void; cls?: string }[] = [
    { key: 'b', label: 'B', tip: tip('rich.bold'), active: on.bold, act: () => editor.chain().focus().toggleBold().run(), cls: 'b' },
    { key: 'i', label: 'I', tip: tip('rich.italic'), active: on.italic, act: () => editor.chain().focus().toggleItalic().run(), cls: 'i' },
    { key: 's', label: 'S', tip: tip('rich.strike'), active: on.strike, act: () => editor.chain().focus().toggleStrike().run(), cls: 's' },
    { key: 'h2', label: 'H1', tip: tip('rich.h1'), active: on.h2, act: () => editor.chain().focus().toggleHeading({ level: 2 }).run() },
    { key: 'h3', label: 'H2', tip: tip('rich.h2'), active: on.h3, act: () => editor.chain().focus().toggleHeading({ level: 3 }).run() },
    { key: 'ul', label: '•', tip: tip('rich.ul'), active: on.bullet, act: () => editor.chain().focus().toggleBulletList().run() },
    { key: 'ol', label: '1.', tip: tip('rich.ol'), active: on.ordered, act: () => editor.chain().focus().toggleOrderedList().run() },
    { key: 'q', label: '❝', tip: tip('rich.quote'), active: on.quote, act: () => editor.chain().focus().toggleBlockquote().run() },
    { key: 'c', label: '</>', tip: tip('rich.code'), active: on.code, act: () => editor.chain().focus().toggleCode().run(), cls: 'mono' },
  ];
  const applyLink = (href: string) => {
    const url = href.trim();
    const chain = editor.chain().focus().extendMarkRange('link');
    if (!url) chain.unsetLink().run();
    else {
      const full = /^(https?:|mailto:)/i.test(url) ? url : `https://${url}`;
      if (editor.state.selection.empty && !on.link) chain.insertContent({ type: 'text', text: url, marks: [{ type: 'link', attrs: { href: full } }] }).run();
      else chain.setLink({ href: full }).run();
    }
    setLinking(null);
  };

  return (
    <div className="rich-bar" role="toolbar" aria-label={both('aria.format')}>
      {tools.map((t) => (
        <button key={t.key} type="button" className={`rich-btn${t.cls ? ` ${t.cls}` : ''}`} aria-pressed={t.active} aria-label={t.tip} data-tip={t.tip} onMouseDown={(e) => e.preventDefault()} onClick={t.act}>{t.label}</button>
      ))}
      <span className="rich-sep" aria-hidden="true" />
      <button type="button" className="rich-btn" aria-pressed={on.link} aria-label={both('aria.addLink')} data-tip={tip('rich.link')} onMouseDown={(e) => e.preventDefault()} onClick={() => setLinking(on.href)}>Link</button>
      <button type="button" className="rich-btn" aria-label={both('aria.insertImage')} data-tip={tip('rich.image')} onMouseDown={(e) => e.preventDefault()} onClick={() => picker.current?.click()}><Bi k="rich.imageBtn" /></button>
      <input ref={picker} type="file" hidden multiple accept="image/*" onChange={(e) => { onPick([...(e.target.files ?? [])]); e.target.value = ''; }} />
      {linking !== null && (
        <form className="rich-link" onSubmit={(e) => { e.preventDefault(); applyLink(String(new FormData(e.currentTarget).get('href') ?? '')); }}>
          <input name="href" className="input" type="text" inputMode="url" autoFocus defaultValue={linking} placeholder="https://…" aria-label={both('aria.linkUrl')}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); setLinking(null); editor.commands.focus(); } }} />
          <button type="submit" className="btn sm primary"><Bi k="rich.apply" /></button>
          {on.link && <button type="button" className="btn sm ghost" onClick={() => applyLink('')}><Bi k="rich.unlink" /></button>}
          <button type="button" className="btn sm ghost" onClick={() => { setLinking(null); editor.commands.focus(); }}><Bi k="btn.cancel" /></button>
        </form>
      )}
    </div>
  );
}
