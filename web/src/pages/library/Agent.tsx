import type { LibraryTenant } from '../../api';
import { Dialog } from '../../components/ui';
import { CopyLine } from './People';
import { Bi } from '../../i18n/Bi';

/** The tenant's on-site agent install link and command, as the project reports them (RT-0228). */
export function AgentDialog({ tenant, close }: { tenant: LibraryTenant; close: () => void }) {
  return (
    <Dialog title={<><Bi k="lib.agent" /> · {tenant.name || tenant.tenant_id}</>} onClose={close}
      footer={<button type="button" className="btn primary" onClick={close}><Bi k="btn.close" /></button>}>
      <div className="stack">
        <p><Bi k="lagent.lead" /></p>
        {tenant.agent_install_command && <CopyLine label="lagent.cmd" value={tenant.agent_install_command} />}
        {tenant.agent_install_url && <CopyLine label="lagent.url" value={tenant.agent_install_url} />}
        <p className="hint"><Bi k="lagent.note" /></p>
      </div>
    </Dialog>
  );
}
