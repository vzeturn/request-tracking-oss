import { useRef, useState } from 'react';
import { linksOf, type AttachmentDto, type EvidenceItem } from '@shared';
import { api } from '../../api';
import { useMe } from '../../App';
import { Field, errorText, useToast } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

/** One criterion's box in the delivery form, with the text of its links kept as typed. */
export interface EvidenceDraft { item: EvidenceItem; linksText: string; files: AttachmentDto[] }

export const draftToItem = (draft: EvidenceDraft): EvidenceItem => ({
  ...draft.item, links: draft.item.na ? [] : linksOf(draft.linksText), attachment_ids: draft.item.na ? [] : draft.files.map((f) => f.id),
});

export const evidenceTextId = (index: number): string => `ev-${index}-text`;

interface Props {
  index: number; requestId: number; draft: EvidenceDraft; error: string;
  onChange: (next: EvidenceDraft) => void;
}

/**
 * The evidence box of one acceptance criterion (RT-0396): what was checked and seen, links and files, or "not
 * applicable" with a reason. Files stay drafts of this request until the delivery is sent; the reminder to mask
 * personal data sits right next to the upload button (PDPL 2025, ND 356/2025).
 */
export function EvidenceBox({ index, requestId, draft, error, onChange }: Props) {
  const me = useMe();
  const toast = useToast();
  const picker = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const { item } = draft;
  const name = `ev-${index}-mode`;
  const set = (patch: Partial<EvidenceItem>) => onChange({ ...draft, item: { ...item, ...patch } });
  const upload = async (list: FileList | null) => {
    if (!list?.length) return;
    setUploading(true);
    const added: AttachmentDto[] = [];
    try {
      for (const file of [...list]) added.push(await api.upload(requestId, file, true));
    } catch (failure) {
      toast(errorText(failure), true);
    } finally {
      setUploading(false);
      if (added.length) onChange({ ...draft, files: [...draft.files, ...added] });
    }
  };
  const remove = async (file: AttachmentDto) => {
    try {
      await api.removeFile(file.id);
      onChange({ ...draft, files: draft.files.filter((f) => f.id !== file.id) });
    } catch (failure) { toast(errorText(failure), true); }
  };
  return (
    <fieldset className={`evidence-box${error ? ' has-gap' : ''}`}>
      <legend><Bi k="dv.criterion" vars={{ n: index + 1 }} /> <span className="evidence-criterion">— {item.criterion}</span></legend>
      <div className="evidence-mode" role="radiogroup" aria-label={both('eb.how', { n: index + 1 })}>
        <label><input type="radio" name={name} checked={!item.na} onChange={() => set({ na: false })} /> <Bi k="eb.checked" /></label>
        <label><input type="radio" name={name} checked={item.na} onChange={() => set({ na: true })} /> <Bi k="eb.na" /></label>
      </div>
      <Field
        label={<Bi k={item.na ? 'eb.naReason' : 'eb.evidence'} />} required error={error}
        hint={<Bi k={item.na ? 'eb.naHint' : 'eb.evHint'} />}
      >
        <textarea id={evidenceTextId(index)} className="textarea" rows={2} value={item.text} onChange={(e) => set({ text: e.target.value })} />
      </Field>
      {!item.na && (
        <>
          <Field label={<Bi k="eb.links" />} optional hint={<Bi k="eb.linksHint" />}>
            <input className="input" inputMode="url" value={draft.linksText} onChange={(e) => onChange({ ...draft, linksText: e.target.value })} />
          </Field>
          <div className="evidence-files">
            <button type="button" className="btn sm" disabled={uploading} aria-describedby={`ev-${index}-privacy`} onClick={() => picker.current?.click()}>
              <Bi k={uploading ? 'eb.uploading' : 'eb.attach'} />
            </button>
            <input
              ref={picker} type="file" multiple hidden tabIndex={-1} aria-hidden="true"
              accept={me.upload.extensions.map((e) => `.${e}`).join(',')}
              onChange={(e) => { void upload(e.target.files); e.target.value = ''; }}
            />
            <p className="evidence-privacy" id={`ev-${index}-privacy`}>
              <Bi k="eb.privacy" />
            </p>
            {draft.files.length > 0 && (
              <ul className="evidence-file-list">
                {draft.files.map((file) => (
                  <li key={file.id}>
                    <span>{file.filename}</span>
                    <button type="button" className="btn ghost sm" onClick={() => void remove(file)} aria-label={both('eb.removeFile', { name: file.filename })}><Bi k="eb.remove" /></button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </fieldset>
  );
}
