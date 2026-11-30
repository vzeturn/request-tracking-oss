import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useDeferredValue, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, type Customer, type FieldSource } from '../api';
import { useMe } from '../App';
import { Dialog, Empty, Failed, Field, Loading, day, errorText, useToast } from '../components/ui';
import { Bi } from '../i18n/Bi';
import { both, t, type Key } from '../i18n';

/**
 * Customer registry (RT-0321): one profile per customer that every project reads. The page shows the few facts people
 * act on first; everything else, with where each fact came from, sits behind "Xem thêm".
 */

const LABELS: Record<string, string> = {
  legal_name: 'Tên pháp lý', brand: 'Thương hiệu', kind: 'Loại hình', tax_code: 'Mã số thuế', address: 'Địa chỉ',
  province: 'Tỉnh/thành', country: 'Quốc gia', website: 'Website', booking_url: 'Trang đặt phòng', timezone: 'Múi giờ',
  currency: 'Tiền tệ', group: 'Tập đoàn/chủ sở hữu', summary: 'Giới thiệu', notes: 'Ghi chú', rooms: 'Số phòng',
  stars: 'Hạng sao', opened_year: 'Năm mở cửa', phones: 'Điện thoại', emails: 'E-mail', languages: 'Ngôn ngữ',
  social: 'Mạng xã hội', contacts: 'Người liên hệ', properties: 'Cơ sở/dịch vụ',
};
/** Shown up front; the rest of the profile waits behind "Xem thêm". */
const KEY_FIELDS = ['kind', 'stars', 'rooms', 'address', 'phones', 'website'];
const CONFIDENCE: Record<FieldSource['confidence'], Key> = { confirmed: 'cust.confirmed', high: 'cust.high', low: 'cust.low' };

const isUrl = (text: string): boolean => /^https?:\/\//i.test(text);

function valueText(field: string, value: unknown): ReactNode {
  if (field === 'stars' && typeof value === 'number') return t('cust.stars', { n: value });
  if (field === 'contacts' && Array.isArray(value)) {
    return <ul className="cust-items">{value.map((c: Record<string, string>, i) => <li key={i}>{[c.name, c.role, c.phone, c.email].filter(Boolean).join(' · ')}</li>)}</ul>;
  }
  if (field === 'properties' && Array.isArray(value)) {
    return <ul className="cust-items">{value.map((p: Record<string, string | number>, i) => <li key={i}>{[p.name, p.kind, p.rooms ? t('cust.rooms', { n: p.rooms }) : '', p.notes].filter(Boolean).join(' · ')}</li>)}</ul>;
  }
  if (Array.isArray(value)) return value.join(', ');
  const text = String(value);
  return isUrl(text) ? <a href={text} target="_blank" rel="noreferrer noopener">{text.replace(/^https?:\/\/(www\.)?/, '')}</a> : text;
}

function Fact({ field, customer }: { field: string; customer: Customer }) {
  const value = customer.profile[field];
  if (value === undefined) return null;
  const source = customer.sources[field];
  return (
    <div>
      <dt>{LABELS[field] && LABELS[field] !== field ? <Bi k={`cust.f.${field}` as Key} /> : field}</dt>
      <dd>
        {valueText(field, value)}
        {source && (
          <span className={`src${source.confidence === 'low' ? ' cust-low' : ''}`} title={`${source.by} · ${day(source.at)}`}>
            <Bi k={CONFIDENCE[source.confidence]} /> · {isUrl(source.source) ? <a href={source.source} target="_blank" rel="noreferrer noopener">{source.source.replace(/^https?:\/\/(www\.)?/, '')}</a> : source.source}
          </span>
        )}
      </dd>
    </div>
  );
}

function AddCustomer({ close }: { close: (id?: string) => void }) {
  const me = useMe();
  const toast = useToast();
  const [name, setName] = useState('');
  const [website, setWebsite] = useState('');
  const [org, setOrg] = useState(me.orgs[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const result = await api.enrichCustomer({ name: name.trim(), website: website.trim() || undefined, org });
      toast(`Đã điền ${result.filled.length} mục từ ${result.searches} lần tra web. Hồ sơ là nháp, chờ bạn xác nhận.`);
      close(result.customer.id);
    } catch (error) { toast(errorText(error), true); setBusy(false); }
  };
  return (
    <Dialog title={<Bi k="cust.add" />} onClose={() => close()} footer={(
      <>
        <button type="button" className="btn ghost" onClick={() => close()} disabled={busy}><Bi k="btn.cancel" /></button>
        <button type="button" className="btn primary" onClick={() => void run()} disabled={busy || name.trim().length < 2}><Bi k={busy ? 'cust.searching' : 'cust.lookupCreate'} /></button>
      </>
    )}>
      <div className="stack">
        <p><Bi k="cust.addLead" /></p>
        <Field label={<Bi k="cust.name" />}><input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="vd. Blue Bay Resort" autoFocus /></Field>
        <Field label={<Bi k="cust.website" />}><input className="input" type="url" inputMode="url" value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="https://" /></Field>
        <Field label={<Bi k="cust.org" />}>
          <select className="select" value={org} onChange={(e) => setOrg(e.target.value)}>
            <option value="">{t('cust.ownerOnly')}</option>
            {me.orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </Field>
      </div>
    </Dialog>
  );
}

function CustomerDetail({ id }: { id: string }) {
  const me = useMe();
  const owner = me.user.role === 'owner';
  const toast = useToast();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ['customer', id], queryFn: () => api.customer(id) });
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const refresh = (customer: Customer) => {
    queryClient.setQueryData(['customer', id], customer);
    void queryClient.invalidateQueries({ queryKey: ['customers'] });
  };
  const confirm = async () => {
    setBusy(true);
    try { refresh(await api.saveCustomer({ id, status: 'confirmed' })); toast('Đã xác nhận hồ sơ.'); } catch (error) { toast(errorText(error), true); } finally { setBusy(false); }
  };
  const lookUp = async () => {
    setBusy(true);
    try {
      const result = await api.enrichCustomer({ id });
      refresh(result.customer);
      toast(result.filled.length ? `Đã bổ sung ${result.filled.length} mục.` : 'Không có thông tin mới.');
    } catch (error) { toast(errorText(error), true); } finally { setBusy(false); }
  };
  if (query.isPending) return <Loading lines={4} />;
  if (query.error) return <Failed error={query.error} retry={() => void query.refetch()} />;
  const c = query.data;
  const rest = Object.keys(LABELS).filter((f) => !KEY_FIELDS.includes(f) && c.profile[f] !== undefined);
  return (
    <div className="stack">
      <header className="page-head">
        <p><Link to="/customers"><Bi k="cust.back" /></Link></p>
        <h1>{c.name}</h1>
        {typeof c.profile.summary === 'string' && <p>{c.profile.summary}</p>}
      </header>
      {c.status === 'draft' && (
        <div className="banner warn"><p><b><Bi k="cust.draft" /></b> <Bi k="cust.draftHint" /></p></div>
      )}
      <section className="card">
        <div className="card-head">
          <h2><Bi k="cust.main" /></h2>
          {owner && (
            <div className="row">
              <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void lookUp()}><Bi k={busy ? 'cust.searchingShort' : 'cust.lookupMore'} /></button>
              {c.status === 'draft' && <button type="button" className="btn sm" disabled={busy} onClick={() => void confirm()}><Bi k="btn.confirm" /></button>}
            </div>
          )}
        </div>
        <div className="card-body">
          <dl className="cust-facts">{KEY_FIELDS.map((f) => <Fact key={f} field={f} customer={c} />)}</dl>
          {(rest.length > 0 || c.aliases.length > 0) && (
            <div className="cust-more">
              <button type="button" className="btn ghost sm" aria-expanded={more} onClick={() => setMore(!more)}><Bi k={more ? 'cost.less' : 'cust.moreFields'} vars={{ n: rest.length }} /></button>
              {more && (
                <dl className="cust-facts cust-more">
                  {rest.filter((f) => f !== 'summary').map((f) => <Fact key={f} field={f} customer={c} />)}
                  {c.aliases.length > 0 && <div><dt><Bi k="cust.aliases" /></dt><dd>{c.aliases.join(', ')}</dd></div>}
                  <div><dt><Bi k="cust.updated" /></dt><dd>{day(c.updated_at)} · {c.updated_by}</dd></div>
                </dl>
              )}
            </div>
          )}
        </div>
      </section>
      <section className="card">
        <div className="card-head"><h2><Bi k="cust.projects" /> <span className="count-chip num">{c.links.length}</span></h2></div>
        <div className="card-body">
          {c.links.length === 0 ? <p className="hint"><Bi k="cust.noTenant" /></p> : (
            <div className="cust-chips">{c.links.map((l) => <span className="chip" key={`${l.project_id}/${l.tenant_id}`}>{l.project_id} · {l.tenant_name || l.tenant_id}</span>)}</div>
          )}
        </div>
      </section>
    </div>
  );
}

export function Customers() {
  const { id } = useParams();
  const me = useMe();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState('');
  const q = useDeferredValue(query.trim());
  const list = useQuery({ queryKey: ['customers', q], queryFn: () => api.customers(q), enabled: !id });
  const [adding, setAdding] = useState(false);
  if (id) return <div className="page"><CustomerDetail id={id} /></div>;
  return (
    <div className="page">
      <header className="page-head list-head">
        <h1><Bi k="nav.customers" /></h1>
        <p><Bi k="cust.lead" /></p>
      </header>
      <div className="row cust-search">
        <input className="input" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('cust.searchPh')} aria-label={both('cust.search')} style={{ flex: 1 }} />
        {me.user.role === 'owner' && <button type="button" className="btn primary" onClick={() => setAdding(true)}><Bi k="cust.add" /></button>}
      </div>
      <section className="card" aria-labelledby="cust-list-h">
        <h2 id="cust-list-h" className="sr-only"><Bi k="cust.list" /></h2>
        {list.isPending ? <div className="card-body"><Loading lines={3} /></div> : list.error ? <div className="card-body"><Failed error={list.error} retry={() => void list.refetch()} /></div>
          : list.data.length === 0 ? <div className="card-body"><Empty title={<Bi k={q ? 'cust.noMatch' : 'cust.none'} />} /></div> : (
            <div className="rows">
              {list.data.map((c) => (
                <Link className="dr" key={c.id} to={`/customers/${c.id}`}>
                  <div className="m">
                    <div className="t">{c.name}</div>
                    <div className="sub">{[c.kind, c.province, c.links.length ? t('cust.nProjects', { n: c.links.length }) : ''].filter(Boolean).join(' · ') || c.id}</div>
                  </div>
                  <div className="act">{c.status === 'draft' && <span className="pill doing"><Bi k="cust.draftTag" /></span>}</div>
                </Link>
              ))}
            </div>
          )}
      </section>
      {adding && <AddCustomer close={(newId) => { setAdding(false); if (newId) { void queryClient.invalidateQueries({ queryKey: ['customers'] }); navigate(`/customers/${newId}`); } }} />}
    </div>
  );
}
