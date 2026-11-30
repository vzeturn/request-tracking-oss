import { fileSize } from '../../components/ui';
import type { ChatDrive } from '../../api';
import { Bi } from '../../i18n/Bi';
import { both, t, tVi, type Key } from '../../i18n';

export type { ChatDrive };

const SKIPPED = new Set(['binary', 'nested_archive', 'encrypted', 'unsupported_method', 'size_mismatch', 'corrupt', 'over_total']);
type Skipped = 'binary' | 'nested_archive' | 'encrypted' | 'unsupported_method' | 'size_mismatch' | 'corrupt' | 'over_total';
const skippedKey = (reason?: string | null): Key => (reason && SKIPPED.has(reason) ? `drive.${reason as Skipped}` : 'drive.unread');

/**
 * The Drive file under the assistant's reply: its name and size, which files inside were read and which were only
 * listed, and the reminder to mask customers' personal data. The file is attached when the person confirms.
 */
export function DriveCard({ drive }: { drive: ChatDrive }) {
  // A refused link is explained in the reply itself; the card is for a file that was read.
  if (drive.skipped_reason || !drive.name) return null;
  const read = drive.files.filter((f) => f.read).length;
  return (
    <section className="voice-confirm" aria-label={both('drive.region')}>
      <h3><Bi k="drive.title" /> {drive.name} · {fileSize(drive.size)}</h3>
      <p className="muted small">
        <Bi k="drive.read" vars={{ read, total: drive.files.length }} /> <Bi k={drive.attachment_id ? 'drive.attachOnConfirm' : 'drive.cannotAttach'} />
      </p>
      {drive.files.length > 0 && (
        <ul className="chat-cap-list">
          {drive.files.map((f) => (
            <li key={f.path}>
              {f.path} · {fileSize(f.size)} · {f.read ? <Bi k="drive.wasRead" /> : <Bi k="drive.nameOnly" vars={{ why: t(skippedKey(f.reason)) }} viVars={{ why: tVi(skippedKey(f.reason)) }} />}
            </li>
          ))}
        </ul>
      )}
      <p className="small" role="note"><Bi k="drive.privacy" /></p>
    </section>
  );
}
