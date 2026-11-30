import { useQuery } from '@tanstack/react-query';
import { createContext, lazy, Suspense, useContext, useState, type ReactNode } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { ApiError, api, type Me } from './api';
import { ErrorBoundary } from './components/ErrorBoundary';
import { CommandPalette, PaletteButton, usePaletteShortcut } from './components/CommandPalette';
import { ThemeToggle } from './components/Theme';
import { Icon } from './components/Icon';
import { LightboxHost } from './components/lightbox/LightboxHost';
import { navItems } from './components/nav/items';
import { AssistantLauncher } from './components/nav/AssistantLauncher';
import { TabBar } from './components/nav/TabBar';
import { TipLayer } from './components/TipLayer';
import { ViewTransitions } from './components/ViewTransitions';
import { Failed, Lantern, Loading } from './components/ui';
import { RequestDetailPage } from './pages/RequestDetail';
import { Chat } from './pages/Chat';
import { ChatTranscript } from './pages/chat/ChatTranscript';
import { RequestList } from './pages/RequestList';
import { Bi } from './i18n/Bi';
import { t } from './i18n';

// Pages off the main path load on demand so the first paint stays inside the JS budget (scripts/budget.mjs).
// The form only edits an existing request (/r/:id/edit); new requests go through the chat (RT-1690).
const RequestForm = lazy(async () => ({ default: (await import('./pages/RequestForm')).RequestForm }));
const Admin = lazy(async () => ({ default: (await import('./pages/Admin')).Admin }));
const Machines = lazy(async () => ({ default: (await import('./pages/Machines')).Machines }));
const Costs = lazy(async () => ({ default: (await import('./pages/Costs')).Costs }));
const EvidencePage = lazy(async () => ({ default: (await import('./pages/evidence/Evidence')).EvidencePage }));
const AcceptBlockers = lazy(async () => ({ default: (await import('./pages/AcceptBlockers')).AcceptBlockers }));
const RoadmapPage = lazy(async () => ({ default: (await import('./pages/Roadmap')).RoadmapPage }));
const Privacy = lazy(async () => ({ default: (await import('./pages/Privacy')).Privacy }));
const Customers = lazy(async () => ({ default: (await import('./pages/Customers')).Customers }));
const Library = lazy(async () => ({ default: (await import('./pages/Library')).Library }));
const Metrics = lazy(async () => ({ default: (await import('./pages/Metrics')).Metrics }));
const VoiceIntake = lazy(async () => ({ default: (await import('./pages/VoiceIntake')).VoiceIntake }));
const Documents = lazy(async () => ({ default: (await import('./pages/Documents')).Documents }));
// The owner's Claude account bar (RT-0551): its own chunk, loaded only when the owner signs in.
const OwnerToasts = lazy(async () => ({ default: (await import('./components/alerts/OwnerToasts')).OwnerToasts }));
const AccountBar = lazy(async () => ({ default: (await import('./components/AccountBar')).AccountBar }));
const Device = lazy(async () => ({ default: (await import('./pages/Device')).Device }));
const OnDemand = ({ children }: { children: ReactNode }) => <Suspense fallback={<Loading />}>{children}</Suspense>;

/**
 * RT-1690: new requests are collected by the AI chat only. Old /new links (bookmarks, e-mails, a handed draft) land on
 * /chat with their query string (?project=) and state ({ draft }) kept.
 */
function ToChat() {
  const { search, state } = useLocation();
  return <Navigate to={{ pathname: '/chat', search }} state={state} replace />;
}

const MeContext = createContext<Me | null>(null);
export const useMe = (): Me => useContext(MeContext)!;
export const ROLE_LABELS = { owner: 'Chủ dự án', partner: 'Đối tác', viewer: 'Chỉ xem' } as const;
const ROLE_KEYS = { owner: 'role.owner', partner: 'role.partner', viewer: 'role.viewer' } as const;

function NotInvited({ message }: { message: string }) {
  return (
    <div className="main"><div className="page narrow-page">
      <div className="card"><div className="empty">
        <Lantern size={40} className="dim" />
        <h3><Bi k="auth.notInvited" /></h3>
        <p>{message}</p>
        <p className="hint mt-3"><Bi k="auth.askOwner" /></p>
        <a className="btn mt-4" href="/logout"><Bi k="auth.otherEmail" /></a>
      </div></div>
    </div></div>
  );
}

export function App() {
  const me = useQuery({ queryKey: ['me'], queryFn: api.me, staleTime: 5 * 60_000 });
  const { pathname } = useLocation();
  // RT-0518 A4: the command palette (Ctrl+K / ⌘K, or the button above the menu) for every signed-in person.
  const [palette, setPalette] = useState(false);
  usePaletteShortcut(() => { if (me.data) setPalette(true); });
  if (me.isPending) return <div className="main"><div className="page"><Loading /></div></div>;
  if (me.error) {
    if (me.error instanceof ApiError && me.error.status === 403) return <NotInvited message={me.error.message} />;
    return <div className="main"><div className="page"><Failed error={me.error} retry={() => window.location.reload()} /></div></div>;
  }
  const { user } = me.data;
  const canCreate = user.role !== 'viewer';
  const nav = navItems(me.data);
  return (
    <MeContext.Provider value={me.data}>
      <TipLayer />
      <ViewTransitions />
      <LightboxHost />
      {palette && <CommandPalette pages={nav} onClose={() => setPalette(false)} />}
      <div className="shell">
        <aside className="side">
          <div className="brand">
            <div className="brand-mark" aria-hidden="true" />
            <div><div className="brand-name">Request <b>Tracking</b></div><div className="brand-sub">{me.data.org?.name ?? <Bi k="nav.allProjects" />}</div></div>
          </div>
          <PaletteButton onOpen={() => setPalette(true)} />
          <nav className="nav" aria-label="Điều hướng chính">
            {nav.map((item) => <NavLink key={item.to} to={item.to} end={item.end}><Icon name={item.icon} /><span><Bi k={item.label} /></span></NavLink>)}
          </nav>
          <div className="side-foot">
            <div className="who">{user.name}</div>
            <div className="mail"><Bi k={ROLE_KEYS[user.role]} /> · {user.email}</div>
            <div className="foot-actions">
              <ThemeToggle />
              <a className="btn ghost sm" href="/logout" aria-label={t('nav.logout')}><Icon name="logout" size={16} /><span className="foot-label"><Bi k="nav.logout" /></span></a>
            </div>
          </div>
        </aside>
        <main className="main">
          <ErrorBoundary key={pathname}>
            <Routes>
              <Route path="/" element={<RequestList />} />
              <Route path="/new" element={canCreate ? <ToChat /> : <Navigate to="/" replace />} />
              <Route path="/chat" element={canCreate ? <Chat /> : <Navigate to="/" replace />} />
              <Route path="/chat/:id" element={<ChatTranscript />} />
              <Route path="/evidence/:id" element={<OnDemand><EvidencePage /></OnDemand>} />
              <Route path="/voice" element={canCreate ? <OnDemand><VoiceIntake /></OnDemand> : <Navigate to="/" replace />} />
              <Route path="/documents" element={canCreate ? <OnDemand><Documents /></OnDemand> : <Navigate to="/" replace />} />
              <Route path="/r/:id" element={<RequestDetailPage />} />
              <Route path="/r/:id/edit" element={<OnDemand><RequestForm /></OnDemand>} />
              <Route path="/costs" element={me.data.billing ? <OnDemand><Costs /></OnDemand> : <Navigate to="/" replace />} />
              <Route path="/costs/:month" element={me.data.billing ? <OnDemand><Costs /></OnDemand> : <Navigate to="/" replace />} />
              <Route path="/metrics" element={<OnDemand><Metrics /></OnDemand>} />
              <Route path="/roadmap" element={user.role === 'owner' ? <OnDemand><RoadmapPage /></OnDemand> : <Navigate to="/" replace />} />
              <Route path="/machines" element={user.role === 'owner' ? <OnDemand><Machines /></OnDemand> : <Navigate to="/" replace />} />
              <Route path="/acceptance" element={user.role === 'owner' ? <OnDemand><AcceptBlockers /></OnDemand> : <Navigate to="/" replace />} />
              <Route path="/customers" element={canCreate ? <OnDemand><Customers /></OnDemand> : <Navigate to="/" replace />} />
              <Route path="/customers/:id" element={canCreate ? <OnDemand><Customers /></OnDemand> : <Navigate to="/" replace />} />
              <Route path="/app" element={<OnDemand><Device /></OnDemand>} />
              <Route path="/privacy" element={<OnDemand><Privacy owner={user.role === 'owner'} /></OnDemand>} />
              <Route path="/library" element={<OnDemand><Library /></OnDemand>} />
              <Route path="/library/:project" element={<OnDemand><Library /></OnDemand>} />
              <Route path="/admin" element={user.role === 'owner' ? <OnDemand><Admin /></OnDemand> : <Navigate to="/" replace />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </ErrorBoundary>
        </main>
        {canCreate && <AssistantLauncher pathname={pathname} />}
        {user.role === 'owner' && <Suspense fallback={null}><AccountBar /></Suspense>}
        {user.role === 'owner' && <Suspense fallback={null}><OwnerToasts /></Suspense>}
        <TabBar me={me.data} items={nav} roleLabel={ROLE_KEYS[user.role]} />
      </div>
    </MeContext.Provider>
  );
}
