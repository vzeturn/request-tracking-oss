import { useQuery } from '@tanstack/react-query';
import { api, type AccountAction, type LibraryAccount, type LibraryProject } from '../../api';
import { Empty, Failed, Loading, ago } from '../../components/ui';
import { ACTION_TEXT, type ActionTarget } from './ActionDialog';
import { Bi } from '../../i18n/Bi';
import { both, t, tVi } from '../../i18n';

const ROW_ACTIONS: AccountAction[] = ['reset_password', 'reset_mfa', 'reset_passkeys', 'unlock'];

/**
 * Admin accounts of one scope, read live from the project; action buttons only for organisation admins. Zero-trust
 * scopes (platform, RT-0228) are read-only: no password or MFA to manage, access goes through the people card.
 */
export function AccountList({ project, scope, tenantId = '', tenantName = '', act, zeroTrust = false }: {
  project: LibraryProject; scope: 'platform' | 'tenant'; tenantId?: string; tenantName?: string; act: (target: ActionTarget) => void;
  zeroTrust?: boolean;
}) {
  const canAct = project.can_act && !zeroTrust;
  const accounts = useQuery({
    queryKey: ['library-accounts', project.id, scope, tenantId],
    queryFn: () => api.libraryAccounts(project.id, scope, tenantId),
    enabled: project.tools.accounts,
    retry: false,
  });
  const unsupported = (action: AccountAction) => project.unsupported.includes(`${scope}:${action}`);
  const target = (action: AccountAction, account?: LibraryAccount): ActionTarget => ({
    project: project.id, scope, action, ...(tenantId ? { tenant_id: tenantId, tenant_name: tenantName } : {}),
    ...(account ? { account_id: account.account_id, account_label: `${account.display_name || account.login} (${account.login})` } : {}),
  });
  const button = (action: AccountAction, account?: LibraryAccount) => {
    const off = unsupported(action);
    return (
      <button
        key={action} type="button" className="btn ghost sm" aria-disabled={off} disabled={off}
        data-tip={off ? tVi('lact.unsupported') : undefined} onClick={() => act(target(action, account))}
        aria-label={account ? both('lacc.actionFor', { action: t(ACTION_TEXT[action].label), login: account.login }) : both(ACTION_TEXT[action].label)}
      >
        <Bi k={ACTION_TEXT[action].label} />
      </button>
    );
  };

  if (!project.tools.accounts) return <p className="hint"><Bi k="lacc.noTool" /></p>;
  return (
    <div className="stack-s">
      {canAct && <div className="row">{button('create')}</div>}
      {accounts.isPending ? <Loading lines={3} /> : accounts.error ? <Failed error={accounts.error} retry={() => void accounts.refetch()} /> :
        accounts.data.accounts.length === 0 ? <Empty title={<Bi k="lacc.none" />} /> : (
          <div className="rows">
            {accounts.data.accounts.map((a) => (
              <div className="dr" key={a.account_id}>
                <div className="m">
                  <div className="t">{a.display_name || a.login}</div>
                  <div className="sub">
                    {a.login}{a.email ? ` · ${a.email}` : ''} · {a.role || <Bi k="lacc.noRole" />} · {a.last_sign_in_at ? <Bi k="lacc.signedIn" vars={{ ago: ago(a.last_sign_in_at) }} /> : <Bi k="lacc.never" />}
                  </div>
                </div>
                <div className="act">
                  {!a.active && <span className="pill"><Bi k="lacc.off" /></span>}
                  {a.locked && <span className="pill"><Bi k="lacc.locked" /></span>}
                  {!zeroTrust && <span className={`pill ${a.mfa_enabled ? 'done' : ''}`}><Bi k={a.mfa_enabled ? 'lacc.mfa' : 'lacc.noMfa'} /></span>}
                  {!zeroTrust && a.passkeys > 0 && <span className="chip num"><Bi k="lacc.passkeys" vars={{ n: a.passkeys }} /></span>}
                  {canAct && ROW_ACTIONS.map((action) => button(action, a))}
                </div>
              </div>
            ))}
          </div>
        )}
    </div>
  );
}
