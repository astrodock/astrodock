import { useState, useEffect } from 'react';
import { useParams, Link } from 'react-router-dom';
import * as api from '../lib/api';
import { appHost, appUrl } from '../lib/appUrl';
import DeploysTab from '../components/DeploysTab';
import EnvVarsTab from '../components/EnvVarsTab';
import HistoryTab from '../components/HistoryTab';
import TerminalTab from '../components/TerminalTab';
import LogsTab from '../components/LogsTab';
import SettingsTab from '../components/SettingsTab';
import OperationsTab from '../components/OperationsTab';
import SignInTab from '../components/SignInTab';
import DomainsTab from '../components/DomainsTab';
import FeedbackTab from '../components/FeedbackTab';
import WorkTab from '../components/WorkTab';
import useConfirm from '../lib/useConfirm';

const BASE_TABS = ['deploys', 'env', 'domains', 'signin', 'feedback', 'work', 'logs', 'history', 'operations', 'settings'];
const TAB_LABELS = { deploys: 'Deploys', env: 'Variables', domains: 'Domains', signin: 'Sign-In', feedback: 'Feedback', work: 'Work', logs: 'Logs', history: 'History', operations: 'Operations', settings: 'Settings' };

const STATUS_LABELS = {
  online: { label: 'Running', className: 'active' },
  stopped: { label: 'Stopped', className: 'inactive' },
  errored: { label: 'Errored', className: 'errored' },
  unavailable: { label: 'Unknown', className: 'inactive' }
};

function formatUptime(ms) {
  if (!ms) return '';
  const secs = Math.floor((Date.now() - ms) / 1000);
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h`;
  return `${Math.floor(secs / 86400)}d`;
}

function formatMemory(bytes) {
  if (!bytes) return '';
  return `${Math.round(bytes / 1024 / 1024)}MB`;
}

// Saved variables the running app does not have yet. A process gets its
// variables when it starts, so until then it goes on with the old ones.
function PendingEnv({ pending, stopped, busy, onRestart }) {
  const restart = stopped ? [] : pending.restart || [];
  const rebuild = pending.rebuild || [];
  if (!restart.length && !rebuild.length) return null;
  return (
    <div className="rcard warn pending-env" role="status">
      <span className="led warn" />
      <div>
        {restart.length > 0 && (
          <p><b>{restart.join(', ')} changed since this app last started.</b> The app has the old {restart.length === 1 ? 'value' : 'values'} until it restarts.</p>
        )}
        {rebuild.length > 0 && (
          <p><b>{rebuild.join(', ')} changed since this app was last built.</b> {rebuild.length === 1 ? 'It is' : 'They are'} compiled in, so the change needs a deploy.</p>
        )}
      </div>
      {restart.length > 0 && (
        <button className="primary" onClick={onRestart} disabled={busy}>{busy ? 'Restarting…' : 'Restart Now'}</button>
      )}
    </div>
  );
}

export default function AppDetailPage() {
  const { slug } = useParams();
  const [app, setApp] = useState(null);
  const [missingRequired, setMissingRequired] = useState([]);
  const [procStatus, setProcStatus] = useState(null);
  const [pending, setPending] = useState({ restart: [], rebuild: [] });
  const [activeTab, setActiveTab] = useState('deploys');
  const [error, setError] = useState('');
  const [action, setAction] = useState(null);   // result of the last restart/stop
  // Off on most platforms. Asked rather than assumed, so a platform without the
  // terminal shows no tab at all rather than one that errors when clicked.
  const [execEnabled, setExecEnabled] = useState(false);
  const [confirmNode, ask] = useConfirm();

  async function load() {
    try {
      const data = await api.getApp(slug);
      setApp(data.app);
      setMissingRequired(data.missingRequired || []);
    } catch (err) {
      setError(err.message);
    }
    loadPending();
  }

  // Variables saved since the app last started. Asked with the status as well,
  // so a change made from the CLI shows here too.
  async function loadPending() {
    try { setPending(await api.getPendingEnv(slug)); } catch { /* no permission to read variables */ }
  }

  async function loadStatus() {
    try {
      const data = await api.getAppStatus(slug);
      setProcStatus(data);
    } catch { /* ignore */ }
  }

  useEffect(() => { load(); loadStatus(); }, [slug]);

  const tabs = execEnabled
    ? BASE_TABS.flatMap((t) => (t === 'operations' ? ['operations', 'terminal'] : [t]))
    : BASE_TABS;

  useEffect(() => {
    api.getAppExecEnabled(slug)
      .then((d) => setExecEnabled(!!d.enabled))
      .catch(() => setExecEnabled(false));
  }, [slug]);

  // Refresh status periodically
  useEffect(() => {
    const interval = setInterval(() => { loadStatus(); loadPending(); }, 10000);
    return () => clearInterval(interval);
  }, [slug]);

  // Restart used to fire and say nothing: the request returned 200, the status
  // refreshed a second later, and an app that died again immediately looked
  // exactly like a button that did nothing. Report what the process is actually
  // doing a moment afterwards, which is the part that answers the question.
  async function handleRestart() {
    setError('');
    setAction({ busy: true, text: 'Restarting…' });
    try {
      const done = await api.restartApp(slug);
      loadPending();
      await new Promise((r) => setTimeout(r, 1500));
      const after = await api.getAppStatus(slug).catch(() => null);
      setProcStatus(after);
      const state = after && after.status;
      setAction(state === 'online'
        ? { busy: false, ok: true, text: `Running${after.pid ? ` (pid ${after.pid})` : ''}${done.loaded?.length ? `. New values loaded: ${done.loaded.join(', ')}` : ''}${done.reloaded === false ? '. It still has the variables from its last deploy: deploy it once on this version of Astrodock, and a restart will load new ones' : ''}` }
        : { busy: false, ok: false, text: state === 'errored'
          ? `Restarted, but the process is errored after ${after.restarts || 0} restart(s) — see Logs`
          : `Restarted, but the process is ${state || 'not reporting'} — see Logs` });
    } catch (err) {
      setAction({ busy: false, ok: false, text: err.message });
      setError(err.message);
    }
  }

  function handleStop() {
    ask({
      title: 'Stop this app?',
      danger: true,
      confirmLabel: 'Stop It',
      body: (
        <>
          <p>It stops answering requests immediately. Anyone using it right now gets an error.</p>
          <p className="hint">Nothing is deleted — its data, files and settings are all still here,
            and you can start it again whenever you like.</p>
        </>
      ),
      onConfirm: async () => {
        setError('');
        setAction({ busy: true, text: 'Stopping…' });
        try {
          await api.stopApp(slug);
          await new Promise((r) => setTimeout(r, 1200));
          const after = await api.getAppStatus(slug).catch(() => null);
          setProcStatus(after);
          // A stop that leaves something answering means the process the
          // supervisor knows about is not the one holding the port.
          setAction((after && after.status === 'online')
            ? { busy: false, ok: false, text: 'Asked to stop, but a process is still running — check Logs and History' }
            : { busy: false, ok: true, text: 'Stopped' });
        } catch (err) {
          setAction({ busy: false, ok: false, text: err.message });
          setError(err.message);
        }
      }
    });
  }

  if (error && !app) return <div className="error">{error}</div>;
  if (!app) return <p style={{ color: 'var(--text-3)' }}>Loading...</p>;

  const statusInfo = STATUS_LABELS[procStatus?.status] || STATUS_LABELS.unavailable;
  const ledClass = procStatus?.status === 'online' ? 'ok' : (procStatus?.status === 'errored' ? 'crit' : '');

  return (
    <>
      {confirmNode}
    <div>
      <div className="app-detail-head">
        <Link to="/apps" className="adh-back">← Apps</Link>
        <div className="adh-main">
          <div className="adh-id">
            <h1>{app.name}</h1>
            <div className="adh-sub">
              <span className="stt"><span className={`led ${ledClass}`} />{statusInfo.label}</span>
              <a href={appUrl(app.subdomain)} className="ac-host" target="_blank" rel="noopener">
                {appHost(app.subdomain)}
                <svg width="11" height="11" viewBox="0 0 16 16" fill="none"><path d="M6 3H3a1 1 0 00-1 1v9a1 1 0 001 1h9a1 1 0 001-1v-3M9 2h5v5M15 1L8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
              </a>
              <span className="badge repo-badge">{app.runtime?.type === 'docker' ? 'Docker' : 'Node'}</span>
              <span className={`badge ${app.provisioned ? 'active' : 'inactive'}`}>{app.provisioned ? 'Provisioned' : 'Not Provisioned'}</span>
              {app.repoConnected && app.source?.githubRepo && <span className="badge repo-badge">{app.source.githubRepo}</span>}
            </div>
            {app.description && <p className="adh-desc">{app.description}</p>}
          </div>
          <div className="adh-actions">
            <a href={appUrl(app.subdomain)} target="_blank" rel="noopener">Open ↗</a>
            {procStatus && procStatus.status !== 'unavailable' && (
              <button onClick={handleRestart} disabled={action?.busy}>
                {action?.busy ? 'Restarting…' : 'Restart'}
              </button>
            )}
            {procStatus?.status === 'online' && (
              <button className="danger" onClick={handleStop} disabled={action?.busy}>Stop</button>
            )}
          </div>
        </div>

        {/* The result of the last restart or stop. Without it the button was
            indistinguishable from a no-op whenever the process died again. */}
        {action && !action.busy && (
          <p className={`adh-action-result ${action.ok ? 'ok' : 'bad'}`}>{action.text}</p>
        )}

        {procStatus?.status === 'online' && (
          <div className="adh-stats">
            <span className="adh-stat">Uptime <b>{formatUptime(procStatus.uptime)}</b></span>
            <span className="adh-stat">Memory <b>{formatMemory(procStatus.memory)}</b></span>
            <span className="adh-stat">CPU <b>{procStatus.cpu}%</b></span>
            {procStatus.restarts > 0 && <span className="adh-stat">Restarts <b>{procStatus.restarts}</b></span>}
          </div>
        )}

        {/* A stopped or errored app used to show no stats at all, so the one
            number that explains it — how many times it has died — was hidden
            exactly when it mattered. */}
        {procStatus && (procStatus.status === 'errored' || procStatus.status === 'stopped') && (
          <div className="adh-stats">
            <span className="adh-stat">State <b>{procStatus.status === 'errored' ? 'Errored' : 'Stopped'}</b></span>
            <span className="adh-stat">Restarts <b>{procStatus.restarts || 0}</b></span>
            <span className="adh-stat adh-stat-hint">
              {procStatus.status === 'errored'
                ? 'It keeps exiting on start. Logs has the reason.'
                : 'Not running. Restart to bring it back.'}
            </span>
          </div>
        )}
      </div>

      {error && <div className="error">{error}</div>}

      <PendingEnv pending={pending} stopped={procStatus?.status === 'stopped'} busy={action?.busy} onRestart={handleRestart} />

      <div className="tabs">
        {tabs.map(tab => (
          <button
            key={tab}
            className={`tab ${activeTab === tab ? 'active' : ''}`}
            onClick={() => setActiveTab(tab)}
          >
            {TAB_LABELS[tab] || tab}
          </button>
        ))}
      </div>

      <div className="tab-content">
        {activeTab === 'deploys' && <DeploysTab app={app} missingRequired={missingRequired} onRefresh={load} />}
        {activeTab === 'env' && <EnvVarsTab app={app} onRefresh={load} />}
        {activeTab === 'domains' && <DomainsTab app={app} />}
        {activeTab === 'feedback' && <FeedbackTab app={app} />}
        {activeTab === 'work' && <WorkTab app={app} />}
        {activeTab === 'logs' && <LogsTab app={app} />}
        {activeTab === 'history' && <HistoryTab app={app} />}
        {activeTab === 'terminal' && <TerminalTab app={app} />}
        {activeTab === 'signin' && <SignInTab app={app} />}
        {activeTab === 'operations' && <OperationsTab app={app} />}
        {activeTab === 'settings' && <SettingsTab app={app} onRefresh={load} />}
      </div>
    </div>
    </>
  );
}
