import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ROLES, type ApprovalPolicyDto, type OrgDto, type ProjectDto, type Role, type UserDto } from '@shared';
import { ApiError, api } from '../api';
import { Dialog, Failed, Field, Loading, ago, day, errorText, useToast } from '../components/ui';
import { AutoApproveFields } from './AutoApproveFields';
import { Bi } from '../i18n/Bi';
import { both, t } from '../i18n';

const NEW_USER: UserDto = { email: '', name: '', org: '', role: 'partner', active: true, org_admin: false };
const NEW_PROJECT: ProjectDto = { id: '', name: '', org: '', description: '', active: true, sort: 0, kind: 'saas', repo_path: '', cost_project_id: '' };
const NEW_ORG: OrgDto = { id: '', name: '' };

/** Device rows store the browser's user-agent; show it the way people name their devices ("Chrome · Windows"). */
export function deviceName(label: string): string {
  if (!label.startsWith('Mozilla/')) return label || t('adm.emailSignIn');
  const browser = /Edg\//.test(label) ? 'Edge' : /OPR\//.test(label) ? 'Opera' : /Firefox\//.test(label) ? 'Firefox'
    : /Chrome\/|CriOS\//.test(label) ? 'Chrome' : /Safari\//.test(label) ? 'Safari' : t('adm.browser');
  const os = /iPhone/.test(label) ? 'iPhone' : /iPad/.test(label) ? 'iPad' : /Android/.test(label) ? 'Android'
    : /Windows/.test(label) ? 'Windows' : /Mac OS X|Macintosh/.test(label) ? 'macOS' : /Linux/.test(label) ? 'Linux' : '';
  return os ? `${browser} · ${os}` : browser;
}

/** Organisations come from the list the owner manages, so a typo can never put someone in an organisation of their own. */
function OrgSelect({ value, orgs, error, onChange }: { value: string; orgs: OrgDto[]; error?: string; onChange: (org: string) => void }) {
  return (
    <Field label={<Bi k="adm.org" />} required error={error} hint={<Bi k="adm.orgHint" />}>
      <select className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="" disabled>{t('adm.pickOrg')}</option>
        {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </select>
    </Field>
  );
}

function OrgDialog({ org, isNew, close }: { org: OrgDto; isNew: boolean; close: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [form, setForm] = useState(org);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      queryClient.setQueryData(['orgs'], await api.saveOrg(form));
      void queryClient.invalidateQueries({ queryKey: ['me'] });
      void queryClient.invalidateQueries({ queryKey: ['requests'] });
      toast('Đã lưu tổ chức.');
      close();
    } catch (error) {
      setFields(error instanceof ApiError ? error.fields ?? {} : {});
      toast(errorText(error), true);
    } finally { setBusy(false); }
  };
  return (
    <Dialog title={<Bi k={isNew ? 'adm.addOrg' : 'adm.editName'} vars={{ name: org.name }} />} onClose={close} footer={(
      <>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}><Bi k="btn.save" /></button>
      </>
    )}>
      <div className="grid-2">
        <Field label={<Bi k="adm.orgId" />} required error={fields.id} hint={<Bi k="adm.idHintFixed" />}><input className="input" value={form.id} disabled={!isNew} onChange={(e) => setForm({ ...form, id: e.target.value })} /></Field>
        <Field label={<Bi k="adm.displayName" />} required error={fields.name}><input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
      </div>
    </Dialog>
  );
}

function UserDialog({ user, isNew, orgs, close }: { user: UserDto; isNew: boolean; orgs: OrgDto[]; close: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [form, setForm] = useState(user);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      queryClient.setQueryData(['users'], await api.saveUser(form));
      toast('Đã lưu người dùng.');
      close();
    } catch (error) {
      setFields(error instanceof ApiError ? error.fields ?? {} : {});
      toast(errorText(error), true);
    } finally { setBusy(false); }
  };
  return (
    <Dialog title={<Bi k={isNew ? 'adm.addUser' : 'adm.editName'} vars={{ name: user.name }} />} onClose={close} footer={(
      <>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}><Bi k="btn.save" /></button>
      </>
    )}>
      <Field label="E-mail" required error={fields.email} hint={<Bi k="adm.userHint" />}>
        <input className="input" type="email" value={form.email} disabled={!isNew} onChange={(e) => setForm({ ...form, email: e.target.value })} />
      </Field>
      <Field label={<Bi k="adm.fullName" />} required error={fields.name}><input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
      <div className="grid-2">
        <OrgSelect value={form.org} orgs={orgs} error={fields.org} onChange={(org) => setForm({ ...form, org })} />
        <Field label={<Bi k="adm.role" />} required error={fields.role}>
          <select className="select" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
            {ROLES.map((role) => <option key={role} value={role}>{t(`role.${role}`)}</option>)}
          </select>
        </Field>
      </div>
      <label className="row"><input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} /> <Bi k="adm.allowed" /></label>
      {form.role === 'partner' && (
        <label className="row">
          <input type="checkbox" checked={form.org_admin} onChange={(e) => setForm({ ...form, org_admin: e.target.checked })} />
          <Bi k="adm.orgAdmin" />
        </label>
      )}
    </Dialog>
  );
}

function ProjectDialog({ project, isNew, orgs, close }: { project: ProjectDto; isNew: boolean; orgs: OrgDto[]; close: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [form, setForm] = useState(project);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const policy = useQuery({ queryKey: ['approval-policy', project.id], queryFn: () => api.approvalPolicy(project.id), enabled: !isNew });
  // Unchanged rules are not sent back: only what the owner touched in this dialog.
  const [rules, setRules] = useState<ApprovalPolicyDto | null>(null);
  const save = async () => {
    setBusy(true);
    try {
      if (rules) {
        const saved = await api.saveApprovalPolicy(project.id, { enabled: rules.enabled, tiers: rules.tiers, max_hours: rules.max_hours, exclude_types: rules.exclude_types });
        queryClient.setQueryData(['approval-policy', project.id], saved);
      }
      queryClient.setQueryData(['projects', 'all'], await api.saveProject(form));
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      toast('Đã lưu dự án.');
      close();
    } catch (error) {
      setFields(error instanceof ApiError ? error.fields ?? {} : {});
      toast(errorText(error), true);
    } finally { setBusy(false); }
  };
  return (
    <Dialog title={<Bi k={isNew ? 'adm.addProject' : 'adm.editName'} vars={{ name: project.name }} />} onClose={close} footer={(
      <>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}><Bi k="btn.save" /></button>
      </>
    )}>
      <div className="grid-2">
        <Field label={<Bi k="adm.projectId" />} required error={fields.id} hint={<Bi k="adm.idHint" />}><input className="input" value={form.id} disabled={!isNew} onChange={(e) => setForm({ ...form, id: e.target.value })} /></Field>
        <Field label={<Bi k="adm.displayName" />} required error={fields.name}><input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
      </div>
      <Field label={<Bi k="wiz.desc" />} optional><textarea className="textarea" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
      <div className="grid-2">
        <OrgSelect value={form.org} orgs={orgs} error={fields.org} onChange={(org) => setForm({ ...form, org })} />
        <Field label={<Bi k="adm.sort" />} optional><input className="input num" type="number" value={form.sort} onChange={(e) => setForm({ ...form, sort: Number(e.target.value) })} /></Field>
      </div>
      <Field label={<Bi k="adm.projectKind" />} hint={<Bi k="adm.kindHint" />}>
        <select className="select" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value === 'dedicated' ? 'dedicated' : 'saas' })}>
          <option value="saas">{t('adm.saas')}</option>
          <option value="dedicated">{t('adm.dedicatedLong')}</option>
        </select>
      </Field>
      <Field label={<Bi k="adm.repoPath" />} optional hint={<Bi k="adm.ownerOnly" />}><input className="input" value={form.repo_path ?? ''} onChange={(e) => setForm({ ...form, repo_path: e.target.value })} /></Field>
      <Field label={<Bi k="adm.costProject" />} optional><input className="input" value={form.cost_project_id ?? ''} onChange={(e) => setForm({ ...form, cost_project_id: e.target.value })} /></Field>
      <label className="row"><input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} /> <Bi k="adm.accepting" /></label>
      {!isNew && (policy.isPending ? <Loading lines={2} /> : policy.error ? <Failed error={policy.error} retry={() => void policy.refetch()} />
        : <AutoApproveFields value={rules ?? policy.data} fields={fields} onChange={setRules} />)}
    </Dialog>
  );
}

function Devices() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const devices = useQuery({ queryKey: ['devices'], queryFn: api.devices });
  const [label, setLabel] = useState('');
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      setLink((await api.deviceLink(label)).url);
      setLabel('');
    } catch (error) { toast(errorText(error), true); } finally { setBusy(false); }
  };
  const revoke = async (id: number) => {
    try {
      queryClient.setQueryData(['devices'], await api.revokeDevice(id));
      toast('Đã thu hồi.');
    } catch (error) { toast(errorText(error), true); }
  };
  return (
    <section className="card">
      <div className="card-head"><div><h2><Bi k="adm.devices" /> <span className="count-chip num">{devices.data?.length ?? '—'}</span></h2><p className="hint"><Bi k="adm.rememberLead" /></p></div></div>
      <div className="card-body stack">
        <div className="row form-row">
          <div className="grow">
            <Field label={<Bi k="adm.deviceName" />} hint={<Bi k="adm.deviceEg" />}><input className="input" value={label} onChange={(e) => setLabel(e.target.value)} /></Field>
          </div>
          <button type="button" className="btn" disabled={busy || label.trim().length < 2} onClick={() => void create()}><Bi k="adm.makeLink" /></button>
        </div>
        {link && (
          <div className="banner ok">
            <div>
              <b><Bi k="adm.openOnDevice" /></b> <Bi k="adm.linkOnce" />
              <input className="input num link-box" readOnly value={link} onFocus={(e) => e.target.select()} aria-label={both('adm.deviceLink')} />
            </div>
          </div>
        )}
      </div>
      {devices.isPending ? <div className="card-body"><Loading lines={2} /></div> : devices.error ? <div className="card-body"><Failed error={devices.error} retry={() => void devices.refetch()} /></div> : (
        <div className="rows">
          {devices.data.map((d) => (
            <div className="dr" key={d.id}>
              <div className="m">
                <div className="t" data-tip={d.label || undefined}>{deviceName(d.label)}</div>
                <div className="sub">{d.email} <Bi k="adm.used" /> {ago(d.last_seen_at)} <Bi k="adm.expires" /> <span className="num">{day(d.expires_at)}</span></div>
              </div>
              <div className="act">
                <span className={`pill ${d.kind === 'device' ? 'done' : ''}`}>{d.kind === 'device' ? <Bi k="adm.remembered" /> : 'E-mail'}</span>
                <button type="button" className="btn ghost sm" onClick={() => void revoke(d.id)}><Bi k="adm.revoke" /></button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function Admin() {
  const users = useQuery({ queryKey: ['users'], queryFn: api.users });
  const projects = useQuery({ queryKey: ['projects', 'all'], queryFn: () => api.projects(true) });
  const orgs =useQuery({ queryKey: ['orgs'], queryFn: api.orgs });
  const [user, setUser] = useState<{ value: UserDto; isNew: boolean } | null>(null);
  const [project, setProject] = useState<{ value: ProjectDto; isNew: boolean } | null>(null);
  const [org, setOrg] = useState<{ value: OrgDto; isNew: boolean } | null>(null);
  const orgList = orgs.data ?? [];
  const orgName = (id: string): string => orgList.find((o) => o.id === id)?.name ?? id;
  return (
    <div className="page admin-page">
      <header className="page-head list-head">
        <h1><Bi k="nav.admin" /></h1>
        <p><Bi k="adm.lead" /></p>
      </header>

      <section className="card">
        <div className="card-head"><h2><Bi k="adm.org" /></h2><button type="button" className="btn sm" onClick={() => setOrg({ value: NEW_ORG, isNew: true })}><Bi k="adm.addOrg" /></button></div>
        {orgs.isPending ? <div className="card-body"><Loading lines={2} /></div> : orgs.error ? <div className="card-body"><Failed error={orgs.error} retry={() => void orgs.refetch()} /></div> : (
          <div className="rows">
            {orgs.data.map((o) => (
              <div className="dr" key={o.id}>
                <div className="m">
                  <div className="t">{o.name}</div>
                  <div className="sub"><span className="num">{o.id}</span> · {projects.data?.filter((p) => p.org === o.id).length ?? 0} <Bi k="adm.projectsDot" /> {users.data?.filter((u) => u.org === o.id).length ?? 0} <Bi k="adm.people" /></div>
                </div>
                <div className="act">
                  <button type="button" className="btn ghost sm" onClick={() => setOrg({ value: o, isNew: false })}><Bi k="btn.edit" /></button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-head"><h2><Bi k="adm.users" /> <span className="count-chip num">{users.data?.filter((u) => u.active).length ?? '—'}</span></h2><button type="button" className="btn sm" onClick={() => setUser({ value: NEW_USER, isNew: true })}><Bi k="adm.addUser" /></button></div>
        {users.isPending ? <div className="card-body"><Loading lines={3} /></div> : users.error ? <div className="card-body"><Failed error={users.error} retry={() => void users.refetch()} /></div> : (
          <div className="rows rows-cols">
            {users.data.map((u) => (
              <div className="dr" key={u.email}>
                <div className="m">
                  <div className="t">{u.name}</div>
                  <div className="sub">{u.email} · {orgName(u.org)} · <Bi k={`role.${u.role}`} />{u.org_admin && <> · <Bi k="adm.orgAdminShort" /></>}</div>
                </div>
                <div className="act">
                  <span className={`pill ${u.active ? 'done' : ''}`}>{u.active ? <Bi k="adm.active" /> : <Bi k="adm.locked" />}</span>
                  <button type="button" className="btn ghost sm" onClick={() => setUser({ value: u, isNew: false })}><Bi k="btn.edit" /></button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-head"><h2><Bi k="wiz.project" /> <span className="count-chip num">{projects.data?.filter((p) => p.active).length ?? '—'}</span></h2><button type="button" className="btn sm" onClick={() => setProject({ value: NEW_PROJECT, isNew: true })}><Bi k="adm.addProject" /></button></div>
        {projects.isPending ? <div className="card-body"><Loading lines={3} /></div> : projects.error ? <div className="card-body"><Failed error={projects.error} retry={() => void projects.refetch()} /></div> : (
          <div className="rows">
            {[...orgList.map((o) => o.id), ...new Set(projects.data.map((p) => p.org).filter((id) => !orgList.some((o) => o.id === id)))].map((orgId) => {
              const group = projects.data.filter((p) => p.org === orgId);
              return group.length === 0 ? null : (
                <div key={orgId} role="group" aria-label={orgName(orgId)}>
                  <div className="group-head"><span>{orgName(orgId)}</span><span className="num">{group.length}</span></div>
                  <div className="rows-cols">
                  {group.map((p) => (
                    <div className="dr" key={p.id}>
                      <div className="m">
                        <div className="t">{p.name}</div>
                        <div className="sub"><span className="num">{p.id}</span> · {p.kind === 'dedicated' ? <Bi k="adm.dedicated" /> : 'SaaS'} <Bi k="adm.costId" /> {p.cost_project_id || '—'}</div>
                      </div>
                      <div className="act">
                        <span className={`pill ${p.active ? 'done' : ''}`}>{p.active ? <Bi k="adm.acceptingShort" /> : <Bi k="adm.off" />}</span>
                        <button type="button" className="btn ghost sm" onClick={() => setProject({ value: p, isNew: false })}><Bi k="btn.edit" /></button>
                      </div>
                    </div>
                  ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <Devices />

      {user && <UserDialog user={user.value} isNew={user.isNew} orgs={orgList} close={() => setUser(null)} />}
      {project && <ProjectDialog project={project.value} isNew={project.isNew} orgs={orgList} close={() => setProject(null)} />}
      {org && <OrgDialog org={org.value} isNew={org.isNew} close={() => setOrg(null)} />}
    </div>
  );
}
