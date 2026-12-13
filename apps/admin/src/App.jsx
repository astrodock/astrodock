import { Routes, Route, Navigate, NavLink, Link, useNavigate, useLocation } from 'react-router-dom';
import { useState, useEffect } from 'react';
import { getToken, clearToken, getSetupStatus, exchangeHandoff, setToken, rememberNext, takeNext, exchangeOwnerLink } from './lib/api';
import * as api from './lib/api';
import LoginPage from './pages/LoginPage';
import SetupPage from './pages/SetupPage';
import OverviewPage from './pages/OverviewPage';
import UsersPage from './pages/UsersPage';
import AppsPage from './pages/AppsPage';
import AppDetailPage from './pages/AppDetailPage';
import PagesPage from './pages/PagesPage';
import PageDetailPage from './pages/PageDetailPage';
import ArtifactsPage from './pages/ArtifactsPage';
import ArtifactDetailPage from './pages/ArtifactDetailPage';
import ActivityPage from './pages/ActivityPage';
import HealthPage from './pages/HealthPage';
import TokensPage from './pages/TokensPage';
import DomainsPage from './pages/DomainsPage';
import SettingsPage from './pages/SettingsPage';
import NotFoundPage from './pages/NotFoundPage';
import Footer from './components/Footer';
import AccountPage from './pages/AccountPage';
import ConnectPage from './pages/ConnectPage';
import ApprovePage from './pages/ApprovePage';
import WelcomePage from './pages/WelcomePage';
import ServerPage from './pages/ServerPage';
import ReauthModal from './components/ReauthModal';
import { InstanceNameContext, DEFAULT_INSTANCE_NAME, tabTitle } from './lib/instance';
import './App.css';

// What the footer dot is allowed to claim.
//
// Read from /health/platform, which is the same cached probe the Health page
// uses: database, object store, runner, certificate. Unreachable is its own
// answer and gets a neutral dot, because "we could not ask" is not "everything
// is fine" and the previous version said fine unconditionally.
function platformState(platform) {
  if (!platform) return { tone: 'unknown', label: 'Status Unknown', title: 'Could not read platform health' };
  const parts = ['database', 'objectstore', 'runner', 'cert'];
  // `starting` is a failure the probe has not confirmed, usually a container
  // still coming up after a restart or update. It is not down.
  const down = parts.filter((k) => platform[k] && platform[k].ok === false && !platform[k].starting);
  const starting = parts.filter((k) => platform[k] && platform[k].ok === false && platform[k].starting);
  const names = { database: 'database', objectstore: 'storage', runner: 'runner', cert: 'certificate' };
  if (!down.length && starting.length) {
    return { tone: 'unknown', label: 'Starting Up', title: `Still starting: ${starting.map((k) => names[k]).join(', ')}` };
  }
  if (!down.length) return { tone: 'ok', label: 'All Systems Normal', title: 'Database, storage, runner and certificate are all answering' };
  const labels = { database: 'Database', objectstore: 'Storage', runner: 'Runner', cert: 'Certificate' };
  return {
    tone: 'bad',
    label: down.length === 1 ? `${labels[down[0]]} Is Down` : `${down.length} Systems Down`,
    title: `Not answering: ${down.map((k) => names[k]).join(', ')}`
  };
}

// The top bar names where you are. Keyed by the first path segment, worded
// exactly as the sidebar words it.
const SECTIONS = {
  overview: 'Overview', apps: 'Apps', pages: 'Pages', artifacts: 'Artifacts', users: 'Users',
  domains: 'Domains', tokens: 'Access Keys', activity: 'Activity', health: 'Health',
  account: 'Your Account', settings: 'Settings', server: 'Server', setup: 'Setup',
  connect: 'Approve an Agent', approve: 'Approvals'
};

// Signed out on a page that needs a session: remember it, so signing in lands
// back here. An approval link opened in a fresh browser is the case that matters.
function ToLogin() {
  const location = useLocation();
  rememberNext(location.pathname + location.search);
  return <Navigate to="/login" />;
}

// An owner the hosted service created has no way to sign in until they set one
// up (lib/owner-setup.js on the server).
function needsSignInSetup(me) {
  const f = me && me.factors;
  return !!f && !f.password && !(f.passkeys || []).length;
}

// An owner with only a password, such as one the setup wizard made, cannot
// approve anything an agent asks for. The Welcome step sets up a passkey or an
// authenticator app first. "Set Up Later" holds it off for this browser session;
// approval pages and Overview still say what is missing.
const FACTOR_LATER = 'astrodock_factor_later';
function needsApprovalSetup(me) {
  if (!me || me.role !== 'owner' || me.canApprove !== false || needsSignInSetup(me)) return false;
  try { return sessionStorage.getItem(FACTOR_LATER) !== '1'; } catch { return true; }
}

function Crumbs({ pathname }) {
  const [first, second] = pathname.replace(/^\/+/, '').split('/');
  const name = SECTIONS[first];
  if (!name) return null;
  if (!second) return <span className="tb-cur">{name}</span>;
  return (
    <>
      <Link to={`/${first}`}>{name}</Link>
      <span className="tb-sep">/</span>
      <span className="tb-cur">{decodeURIComponent(second)}</span>
    </>
  );
}

export default function App() {
  const [isAuthed, setIsAuthed] = useState(!!getToken());
  // index.html always stamps data-theme before paint; 'light' here only matters if
  // that somehow did not run, and must match the default it uses.
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme || 'light');
  // null = still asking. Until we know, render nothing rather than flashing the
  // login form at an operator who has not created an account yet.
  const [setup, setSetup] = useState(null);
  // Who is signed in, and whether the platform's own dependencies are answering.
  // The footer used to assert "System nominal" from a hardcoded string next to a
  // permanently green dot, which told you nothing and could not be wrong.
  const [me, setMe] = useState(null);
  // One confirm-it-is-you prompt for the whole dashboard (lib/api onReauthNeeded).
  const [reauthAsk, setReauthAsk] = useState(null);
  useEffect(() => {
    api.onReauthNeeded(() => new Promise((resolve) => setReauthAsk({ resolve })));
    return () => api.onReauthNeeded(null);
  }, []);
  const [meVersion, setMeVersion] = useState(0);
  // Once the welcome page is up it stays until it says it is done: adding a
  // password is its first step, and the account refresh would otherwise swap
  // in the dashboard before the authenticator app is set up.
  const [welcoming, setWelcoming] = useState(false);
  useEffect(() => { if (needsSignInSetup(me) || needsApprovalSetup(me)) setWelcoming(true); }, [me]);
  const [platform, setPlatform] = useState(null);
  const navigate = useNavigate();
  const location = useLocation();
  // The tab says which instance this is: "<Name> · Astrodock".
  useEffect(() => { document.title = tabTitle(setup?.instanceName); }, [setup?.instanceName]);

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('astrodock_theme', next); } catch { /* ignore */ }
  }

  useEffect(() => {
    // Arriving from the setup wizard at a brand-new origin: the fragment carries a
    // one-shot nonce to trade for a session, because sessionStorage did not follow
    // us across the hostname change. Consume it before anything else decides we are
    // logged out, and strip it from the URL either way so a reload cannot replay it.
    const m = window.location.hash.match(/(?:^|[#&])handoff=([a-f0-9]+)/);
    const owner = window.location.hash.match(/(?:^|[#&])owner=(os_[A-Za-z0-9_-]+)/);
    const finish = () => getSetupStatus().then(setSetup).catch(() => setSetup({ complete: true }));

    const clearHash = () =>
      window.history.replaceState(null, '', window.location.pathname + window.location.search);

    // The hosted service's welcome link. Same shape as the handoff: a one-shot
    // token in the fragment, traded for a session, then stripped from the URL.
    // `next` is where to go once sign-in is set up, such as a waiting CLI sign-in.
    if (owner) {
      const next = new URLSearchParams(window.location.search).get('next');
      if (next) rememberNext(next);
      exchangeOwnerLink(owner[1])
        .then((data) => { setToken(data.token); setIsAuthed(true); })
        .catch(() => { /* expired or used: the login page explains */ })
        .finally(() => { clearHash(); finish(); });
      return;
    }

    if (!m) { finish(); return; }

    exchangeHandoff(m[1])
      .then((data) => { setToken(data.token); setIsAuthed(true); })
      .catch(() => { /* expired or already used — the login page is the right landing */ })
      .finally(() => { clearHash(); finish(); });
  }, []);

  useEffect(() => {
    // Not until the first effect has finished: a welcome or handoff link is
    // still being traded for a session, and sending the browser to /login
    // first loses where it was going.
    if (setup === null) return;
    if (setup && !setup.complete) return; // the wizard owns the screen
    if (!getToken() && window.location.pathname !== '/login') {
      rememberNext();
      navigate('/login');
    }
  }, [navigate, setup]);

  // Footer data. /health/platform serves a cached probe, so polling it is cheap;
  // a failure leaves the dot neutral rather than claiming either answer.
  useEffect(() => {
    if (!isAuthed) { setMe(null); setPlatform(null); return undefined; }
    let alive = true;
    const load = () => {
      api.getAccount().then((d) => alive && setMe(d.user || d)).catch(() => {});
      api.getPlatformHealth().then((d) => alive && setPlatform(d)).catch(() => alive && setPlatform(null));
    };
    load();
    const t = setInterval(load, 60000);
    return () => { alive = false; clearInterval(t); };
    // meVersion reloads the account after the welcome page sets up sign-in.
  }, [isAuthed, meVersion]);

  function handleLogin() {
    setIsAuthed(true);
    // Signed out, /setup/status leaves out the version and domain the sidebar and
    // footer show, so ask again now that there is a session.
    getSetupStatus().then(setSetup).catch(() => {});
    navigate(takeNext() || '/overview');
  }

  async function handleLogout() {
    await api.logout();
    clearToken();
    setIsAuthed(false);
    navigate('/login');
  }

  if (setup === null) return null; // one paint, not a flash of the wrong screen

  const instanceName = setup.instanceName || DEFAULT_INSTANCE_NAME;
  const wrap = (node) => <InstanceNameContext.Provider value={instanceName}>{node}</InstanceNameContext.Provider>;

  // Unconfigured platform: the wizard takes over regardless of route or session.
  // It covers both halves of a fresh install — no administrator yet, and/or no
  // domain yet — so an operator who set ADMIN_EMAIL in .env still lands on the
  // domain step rather than a dashboard pointing at nowhere.
  if (!setup.complete) {
    return wrap(<SetupPage status={setup} />);
  }

  if (!isAuthed) {
    return wrap(
      <Routes>
        <Route path="/login" element={<LoginPage onLogin={handleLogin} />} />
        <Route path="*" element={<ToLogin />} />
      </Routes>
    );
  }

  // Nothing else until this account can sign in again on its own.
  if (welcoming || needsSignInSetup(me)) {
    // A password-only owner (the approvals step) stays on the page they opened,
    // such as an approval link. The hosted owner's first visit goes to Overview.
    const approvalsOnly = !needsSignInSetup(me) && !!me?.factors?.password;
    const done = () => {
      setWelcoming(false); setMeVersion((v) => v + 1);
      const to = takeNext();
      if (to) navigate(to);
      else if (!approvalsOnly) navigate('/overview');
    };
    return wrap(
      <div className="solo">
        {reauthAsk && (
          <ReauthModal
            onConfirm={() => { reauthAsk.resolve(true); setReauthAsk(null); }}
            onCancel={() => { reauthAsk.resolve(false); setReauthAsk(null); }}
          />
        )}
        <WelcomePage email={me?.email} hasPassword={approvalsOnly} onDone={done}
          onLater={approvalsOnly ? () => {
            try { sessionStorage.setItem(FACTOR_LATER, '1'); } catch { /* private mode */ }
            setWelcoming(false);
          } : undefined} />
      </div>
    );
  }

  // A creator (the hosted artifacts service) reaches artifacts and nothing
  // else, so the dashboard shows exactly that.
  if (me && me.role === 'creator') {
    return wrap(
      <div className="app">
        <header className="topbar">
          <Link className="tb-brand" to="/artifacts">
            <span className="logo-text">ASTRO<span className="logo-text-dim">DOCK</span></span>
          </Link>
          <div className="tb-crumbs"><Crumbs pathname={location.pathname} /></div>
        </header>
        <nav className="sidebar">
          <ul className="nav-links">
            <li>
              <NavLink to="/artifacts" className={({ isActive }) => isActive ? 'active' : ''}>
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="2" y="2.6" width="12" height="10.8" rx="1.6" stroke="currentColor" strokeWidth="1.4"/><path d="M2 5.8h12M5.2 8.6h5.6M5.2 11h3.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/></svg>
                Artifacts
              </NavLink>
            </li>
          </ul>
          <div className="sidebar-footer">
            <NavLink to="/account" className={({ isActive }) => `acct-chip${isActive ? ' active' : ''}`}>
              <span className="acct-avatar">{(me.name || me.email || '?').trim()[0]?.toUpperCase()}</span>
              <div className="t"><b>{me.name || me.email}</b><span>Account and Security</span></div>
            </NavLink>
          </div>
        </nav>
        <main className="content">
          <Routes>
            <Route path="/artifacts" element={<ArtifactsPage />} />
            <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
            <Route path="/account" element={<AccountPage theme={theme} onToggleTheme={toggleTheme} onSignOut={handleLogout} />} />
            <Route path="*" element={<Navigate to="/artifacts" replace />} />
          </Routes>
        </main>
      </div>
    );
  }

  return wrap(
    <div className="app">
      {reauthAsk && (
        <ReauthModal
          onConfirm={() => { reauthAsk.resolve(true); setReauthAsk(null); }}
          onCancel={() => { reauthAsk.resolve(false); setReauthAsk(null); }}
        />
      )}
      <header className="topbar">
        <Link className="tb-brand" to="/overview">
          <span className="logo-mark">
            <svg width="26" height="26" viewBox="0 0 34 34" fill="none" aria-hidden="true">
              <circle cx="17" cy="17" r="15" stroke="var(--accent)" strokeWidth="1.4" opacity=".4"/>
              <circle cx="17" cy="17" r="9.5" stroke="var(--accent)" strokeWidth="1.4" opacity=".7"/>
              <circle cx="17" cy="17" r="3.6" fill="var(--accent)"/>
              <g className="orbit-dot"><circle cx="32" cy="17" r="2.3" fill="var(--text)"/></g>
            </svg>
          </span>
          <span className="logo-text">ASTRO<span className="logo-text-dim">DOCK</span></span>
          {instanceName !== DEFAULT_INSTANCE_NAME && <span className="tb-instance" title={instanceName}>{instanceName}</span>}
        </Link>
        <div className="tb-crumbs"><Crumbs pathname={location.pathname} /></div>
        {/* What state the platform is in, and which version it is. Read from the
            platform probe, so it can say no. */}
        <Link className={`sys-line ${platformState(platform).tone}`} to="/settings"
          title={platformState(platform).title}>
          <span className="led" />
          <span className="sys-text">{platformState(platform).label}</span>
        </Link>
        <span className="sys-ver">
          {setup?.version ? `v${String(setup.version).replace(/^v/, '')}` : 'Version Unknown'}
        </span>
      </header>
      <nav className="sidebar">
        <ul className="nav-links">
          <li className="nav-sec">Operate</li>
          <li>
            <NavLink to="/overview" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M2.5 8.6 8 3.2l5.5 5.4M4.2 7.6V13a.6.6 0 0 0 .6.6h6.4a.6.6 0 0 0 .6-.6V7.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/></svg>
              Overview
            </NavLink>
          </li>
          <li>
            <NavLink to="/apps" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="2" y="2" width="5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.4"/><rect x="9" y="2" width="5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.4"/><rect x="2" y="9" width="5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.4"/><rect x="9" y="9" width="5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.4"/></svg>
              Apps
            </NavLink>
          </li>
          <li>
            <NavLink to="/pages" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M3.6 2h5.1l3.7 3.7v8.3H3.6V2z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round"/><path d="M8.6 2v3.8h3.8M5.8 8.8h4.4M5.8 11.2h4.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/></svg>
              Pages
            </NavLink>
          </li>
          <li>
            <NavLink to="/artifacts" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="2" y="2.6" width="12" height="10.8" rx="1.6" stroke="currentColor" strokeWidth="1.4"/><path d="M2 5.8h12M5.2 8.6h5.6M5.2 11h3.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/></svg>
              Artifacts
            </NavLink>
          </li>
          <li className="nav-sec">Network &amp; Access</li>
          <li>
            <NavLink to="/users" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="5.4" r="2.6" stroke="currentColor" strokeWidth="1.4"/><path d="M2.8 13.6c0-2.5 2.3-4.2 5.2-4.2s5.2 1.7 5.2 4.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/></svg>
              Users
            </NavLink>
          </li>
          <li>
            <NavLink to="/domains" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M6.6 9.4a2.6 2.6 0 0 0 3.8.2l2-2a2.7 2.7 0 0 0-3.8-3.8l-1 1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/><path d="M9.4 6.6a2.6 2.6 0 0 0-3.8-.2l-2 2a2.7 2.7 0 0 0 3.8 3.8l1-1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/></svg>
              Domains
            </NavLink>
          </li>
          <li>
            <NavLink to="/tokens" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><circle cx="10.6" cy="5.4" r="3.1" stroke="currentColor" strokeWidth="1.4"/><path d="M8.4 7.6 2.6 13.4v1.2h2.2v-1.5h1.5v-1.5h1.4l1-1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/></svg>
              Access Keys
            </NavLink>
          </li>
          <li>
            <NavLink to="/approve" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M8 1.9 3.2 3.9v3.5c0 3 2 5.7 4.8 6.7 2.8-1 4.8-3.7 4.8-6.7V3.9L8 1.9z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round"/><path d="M5.6 8h4.8M8 5.6v4.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/></svg>
              Approvals
            </NavLink>
          </li>
          <li className="nav-sec">Observe</li>
          <li>
            <NavLink to="/activity" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M1.8 8h2.4l2-4.4 3.6 9 2-4.6h2.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/></svg>
              Activity
            </NavLink>
          </li>
          <li>
            <NavLink to="/health" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M8 13.8S2.4 10.4 2.4 6.5A2.9 2.9 0 0 1 8 5.2a2.9 2.9 0 0 1 5.6 1.3c0 3.9-5.6 7.3-5.6 7.3z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round"/></svg>
              Health
            </NavLink>
          </li>
          <li className="nav-sec">Manage</li>
          <li>
            <NavLink to="/account" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M8 1.9 3.2 3.9v3.5c0 3 2 5.7 4.8 6.7 2.8-1 4.8-3.7 4.8-6.7V3.9L8 1.9z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round"/><path d="m5.9 7.9 1.5 1.5 2.9-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
              Your Account
            </NavLink>
          </li>
          <li>
            <NavLink to="/settings" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M6.6 1.9h2.8l.3 1.7 1.3.75 1.6-.63 1.4 2.42-1.3 1.1v1.5l1.3 1.1-1.4 2.42-1.6-.63-1.3.75-.3 1.7H6.6l-.3-1.7-1.3-.75-1.6.63-1.4-2.42 1.3-1.1v-1.5l-1.3-1.1 1.4-2.42 1.6.63 1.3-.75.3-1.7z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/><circle cx="8" cy="8" r="2" stroke="currentColor" strokeWidth="1.3"/></svg>
              Settings
            </NavLink>
          </li>
          <li>
            <NavLink to="/server" className={({ isActive }) => isActive ? 'active' : ''}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="2.2" y="2.4" width="11.6" height="4.6" stroke="currentColor" strokeWidth="1.4"/><rect x="2.2" y="9" width="11.6" height="4.6" stroke="currentColor" strokeWidth="1.4"/><path d="M4.6 4.7h1.2M4.6 11.3h1.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/></svg>
              Server
            </NavLink>
          </li>
        </ul>
        <div className="sidebar-footer">
          {/* Who you are, pinned. It was an item in the middle of the Manage
              list, which is where you look for things you administer rather than
              for yourself. Theme and sign out moved onto that page with it: they
              are settings about you, and two icon buttons down here were the only
              thing in the sidebar that was not navigation. */}
          <NavLink to="/account" className={({ isActive }) => `acct-chip${isActive ? ' active' : ''}`}>
            <span className="acct-avatar">{(me?.name || me?.email || '?').trim()[0]?.toUpperCase()}</span>
            <div className="t">
              <b>{me?.name || me?.email || 'Your Account'}</b>
              <span>{me?.name && me?.email ? me.email : 'Account and Security'}</span>
            </div>
          </NavLink>
        </div>
      </nav>
      <main className="content">
        <Routes>
          <Route path="/overview" element={<OverviewPage />} />
          <Route path="/users" element={<UsersPage />} />
          {/* The same page underneath, with the user opened over it. Keeping the
              URL means a link from Activity still opens that person, and Back
              still returns to the list rather than leaving the dashboard. */}
          <Route path="/users/:id" element={<UsersPage />} />
          <Route path="/apps" element={<AppsPage />} />
          <Route path="/apps/:slug" element={<AppDetailPage />} />
          <Route path="/pages" element={<PagesPage />} />
          <Route path="/pages/:pageId" element={<PageDetailPage />} />
          <Route path="/artifacts" element={<ArtifactsPage />} />
          <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
          <Route path="/tokens" element={<TokensPage />} />
          <Route path="/connect" element={<ConnectPage />} />
          <Route path="/connect/:code" element={<ConnectPage />} />
          <Route path="/approve" element={<ApprovePage />} />
          <Route path="/approve/:id" element={<ApprovePage />} />
          <Route path="/domains" element={<DomainsPage />} />
          <Route path="/activity" element={<ActivityPage />} />
          <Route path="/health" element={<HealthPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/server" element={<ServerPage />} />
          <Route path="/account" element={<AccountPage theme={theme} onToggleTheme={toggleTheme} onSignOut={handleLogout} />} />
          {/* Reachable after setup so a deferred domain can still be finished. */}
          <Route path="/setup" element={<SetupPage status={setup} />} />
          {/* Where the setup wizard and a bare address land. */}
          <Route path="/" element={<Navigate to="/overview" replace />} />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
        <Footer version={setup?.version} baseDomain={setup?.baseDomain} />
      </main>
    </div>
  );
}
