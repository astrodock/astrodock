import { useState, useEffect } from 'react';
import * as api from '../lib/api';
import EmptyState from '../components/EmptyState';
import SettingsGroup from '../components/SettingsGroup';
import EmailSetup from '../components/EmailSetup';
import BackupsSection from '../components/BackupsSection';
import MobileSection from '../components/MobileSection';
import AboutSection from '../components/AboutSection';
import PageHeader from '../components/PageHeader';
import useConfirm from '../lib/useConfirm';
import Select from '../components/Select';

const CATEGORIES = [
  { key: 'health', label: 'App Health' }, { key: 'deploy', label: 'Deploys' },
  { key: 'pages', label: 'Pages' }, { key: 'auth', label: 'Sign-Ins' },
  { key: 'audit', label: 'Setting Changes' }, { key: 'system', label: 'System' }
];
const SEVERITIES = [
  { v: 'info', label: 'Anything' }, { v: 'warning', label: 'Warnings & Up' }, { v: 'critical', label: 'Only Urgent' }
];
const FORMATS = ['json', 'slack', 'discord'];
const FORMAT_LABEL = { json: 'JSON', slack: 'Slack', discord: 'Discord' };
const cap = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1) : s);
const SEVRANK = { info: 0, warning: 1, critical: 2 };
const SEVCOLOR = { critical: 'var(--danger)', warning: 'var(--warning)', info: 'var(--text-3)' };
const sevWord = (s) => (s === 'critical' ? 'Urgent' : cap(s));

const EVENTS = {
  health: [{ l: 'An app goes down', s: 'critical' }, { l: 'An app comes back', s: 'warning' }],
  deploy: [{ l: 'A deploy fails', s: 'critical' }, { l: 'A deploy succeeds', s: 'info' }],
  pages: [{ l: 'A page is published', s: 'info' }, { l: 'A page is deleted', s: 'info' }],
  auth: [{ l: 'Repeated failed sign-ins', s: 'warning' }],
  audit: [{ l: 'A platform setting changes', s: 'info' }, { l: 'A custom domain is added', s: 'info' }],
  system: [{ l: 'A backup fails', s: 'critical' }, { l: 'Disk is filling up', s: 'warning' }, { l: 'A core service is unreachable', s: 'critical' }, { l: 'A certificate is expiring', s: 'warning' }]
};
function previewEvents(categories, minSeverity) {
  const cats = categories.length ? categories : Object.keys(EVENTS);
  const mr = SEVRANK[minSeverity];
  const out = [];
  cats.forEach((c) => (EVENTS[c] || []).forEach((e) => { if (SEVRANK[e.s] >= mr) out.push(e); }));
  return out;
}

const emptyRule = { name: '', enabled: true, channel: 'email', target: { to: '', url: '', format: 'json', users: 'operators' }, categories: [], minSeverity: 'warning', appScope: [] };

// Where a push rule sends: every operator, or the people it names.
const pushWhere = (users) => (users === 'operators' ? 'Every operator' : `${(users || []).length} ${(users || []).length === 1 ? 'person' : 'people'}`);

function RuleModal({ initial, onClose, onSaved }) {
  const [r, setR] = useState(() => ({ ...emptyRule, ...initial, target: { ...emptyRule.target, ...(initial?.target || {}) }, categories: initial?.categories || [], appScope: initial?.appScope || [] }));
  const [scopeText, setScopeText] = useState((initial?.appScope || []).join(', '));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [people, setPeople] = useState(null);
  const editing = !!initial?.id;
  // The people a push rule can name, loaded only once someone picks Push.
  useEffect(() => {
    if (r.channel !== 'push' || people) return;
    api.getUsers().then((d) => setPeople((d.users || []).filter((u) => u.isActive))).catch(() => setPeople([]));
  }, [r.channel, people]);
  const pushUsers = Array.isArray(r.target.users) ? r.target.users : null;
  const togglePerson = (id) => setR((cur) => {
    const list = Array.isArray(cur.target.users) ? cur.target.users : [];
    return { ...cur, target: { ...cur.target, users: list.includes(id) ? list.filter((x) => x !== id) : [...list, id] } };
  });
  const toggleCat = (c) => setR((cur) => ({ ...cur, categories: cur.categories.includes(c) ? cur.categories.filter((x) => x !== c) : [...cur.categories, c] }));
  const preview = previewEvents(r.categories, r.minSeverity);

  async function submit(e) {
    e.preventDefault();
    setSaving(true); setError('');
    const payload = {
      name: r.name, enabled: r.enabled, channel: r.channel,
      target: r.channel === 'email' ? { to: r.target.to.trim() }
        : r.channel === 'push' ? { users: r.target.users }
          : { url: r.target.url.trim(), format: r.target.format },
      categories: r.categories, minSeverity: r.minSeverity,
      appScope: scopeText.split(',').map((s) => s.trim()).filter(Boolean)
    };
    try { editing ? await api.updateNotificationRule(initial.id, payload) : await api.createNotificationRule(payload); onSaved(); }
    catch (err) { setError(err.message); } finally { setSaving(false); }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <form className="modal modal-wide" onClick={(e) => e.stopPropagation()} noValidate onSubmit={submit}>
        <h2>{editing ? 'Edit Notification Rule' : 'New Notification Rule'}</h2>
        {error && <div className="error">{error}</div>}

        <label>Give It a Name<input value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} placeholder="e.g. Slack #ops when something fails" autoFocus /></label>

        <label style={{ marginBottom: 6 }}>How should we tell you?</label>
        <div className="seg" style={{ marginBottom: 16 }}>
          <button type="button" className={r.channel === 'email' ? 'sel' : ''} onClick={() => setR({ ...r, channel: 'email' })}>Email</button>
          <button type="button" className={r.channel === 'webhook' ? 'sel' : ''} onClick={() => setR({ ...r, channel: 'webhook' })}>Webhook</button>
          <button type="button" className={r.channel === 'push' ? 'sel' : ''} onClick={() => setR({ ...r, channel: 'push' })}>Push</button>
        </div>

        {r.channel === 'email' ? (
          <label>Email Address<input type="email" value={r.target.to} onChange={(e) => setR({ ...r, target: { ...r.target, to: e.target.value } })} placeholder="alerts@example.com" required /></label>
        ) : r.channel === 'push' ? (
          <>
            <label style={{ marginBottom: 6 }}>Who Gets It <span style={{ fontWeight: 400, color: 'var(--text-3)' }}>— in the Astrodock app on their phones, and in its inbox</span></label>
            <div className="seg" style={{ marginBottom: 12 }}>
              <button type="button" className={!pushUsers ? 'sel' : ''} onClick={() => setR({ ...r, target: { ...r.target, users: 'operators' } })}>Every Operator</button>
              <button type="button" className={pushUsers ? 'sel' : ''} onClick={() => setR({ ...r, target: { ...r.target, users: pushUsers || [] } })}>Specific People</button>
            </div>
            {pushUsers && (
              <div className="opt-list" style={{ marginBottom: 16, maxHeight: 220, overflowY: 'auto' }}>
                {people === null ? <span style={{ color: 'var(--text-3)', fontSize: 13 }}>Loading…</span> : people.map((u) => (
                  <div className={`opt-row ${pushUsers.includes(u.id) ? 'on' : ''}`} key={u.id}>
                    <span className="name">{u.name}<code>{u.email}</code></span>
                    <span className={`mini-toggle ${pushUsers.includes(u.id) ? 'on' : ''}`} role="switch"
                      aria-checked={pushUsers.includes(u.id)} aria-label={`Send to ${u.name}`}
                      onClick={() => togglePerson(u.id)} />
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <>
            <label>Webhook URL<input value={r.target.url} onChange={(e) => setR({ ...r, target: { ...r.target, url: e.target.value } })} placeholder="https://hooks.slack.com/services/…" required /></label>
            <label>Payload Format
              <Select value={r.target.format} onChange={(v) => setR({ ...r, target: { ...r.target, format: v } })}
                options={FORMATS.map((f) => ({ value: f, label: FORMAT_LABEL[f] }))} />
            </label>
          </>
        )}

        <label style={{ marginBottom: 6 }}>What should this rule cover? <span style={{ fontWeight: 400, color: 'var(--text-3)' }}>— pick none to cover everything</span></label>
        <div className="seg-pills" style={{ marginBottom: 16 }}>
          {CATEGORIES.map((c) => (
            <button type="button" key={c.key} className={`pillbtn ${r.categories.includes(c.key) ? 'sel' : ''}`} onClick={() => toggleCat(c.key)}>{c.label}</button>
          ))}
        </div>

        <label style={{ marginBottom: 6 }}>How important does it need to be?</label>
        <div className="seg" style={{ marginBottom: 8 }}>
          {SEVERITIES.map((s) => <button type="button" key={s.v} className={r.minSeverity === s.v ? 'sel' : ''} onClick={() => setR({ ...r, minSeverity: s.v })}>{s.label}</button>)}
        </div>

        <label style={{ marginBottom: 6 }}>You’ll Be Notified About</label>
        <div className="preview-box">
          {preview.length === 0 ? <span style={{ color: 'var(--text-3)', fontSize: 13 }}>Nothing matches yet.</span> : preview.map((e, i) => (
            <div className="prow" key={i}><span className="led" style={{ background: SEVCOLOR[e.s], boxShadow: 'none', width: 6, height: 6 }} />{e.l}<span style={{ marginLeft: 'auto', fontFamily: 'var(--mono)', fontSize: 10, textTransform: 'uppercase', color: SEVCOLOR[e.s] }}>{sevWord(e.s)}</span></div>
          ))}
        </div>

        <label style={{ marginTop: 16 }}>Limit to Apps <span style={{ fontWeight: 400, color: 'var(--text-3)' }}>(comma-separated slugs; blank = all)</span><input value={scopeText} onChange={(e) => setScopeText(e.target.value)} placeholder="blog, notes" /></label>
        <div className="opt-list" style={{ marginTop: 10 }}>
          <div className={`opt-row ${r.enabled ? 'on' : ''}`}>
            <span className="name">Rule Is On</span>
            <span className={`mini-toggle ${r.enabled ? 'on' : ''}`} role="switch" aria-checked={r.enabled}
              aria-label="Rule Is On" onClick={() => setR({ ...r, enabled: !r.enabled })} />
          </div>
        </div>

        <div className="modal-actions"><button type="button" onClick={onClose}>Cancel</button><button type="submit" disabled={saving}>{saving ? 'Saving…' : (editing ? 'Save' : 'Create Rule')}</button></div>
      </form>
    </div>
  );
}

const ALERT_KEYS = ['alerts.email_to', 'alerts.disk_threshold_percent', 'alerts.app_traffic_mb_per_hour'];
const SECURITY_KEYS = ['security.require_mfa', 'security.agent_approvals'];
const SITE_KEYS = ['routing.apex_app', 'routing.apex_redirect', 'routing.apex_www', 'routing.redirects'];
const LOG_KEYS = ['logging.page_view_ip', 'logging.auth_log_retention_days',
  'logging.page_view_retention_days', 'logging.artifact_log_retention_days', 'logging.app_access_logs', 'updates.check'];
const GOOGLE_KEYS = ['google.client_id', 'google.client_secret', 'google.allowed_domains'];
const LAUNCH_KEYS = ['launch.issuer', 'launch.origin', 'launch.secret'];
const REGISTRY_KEYS = ['registry.user', 'registry.token'];
const AI_KEYS = ['ai.anthropic_key', 'ai.model'];
const ARTIFACT_KEYS = ['artifacts.domain', 'artifacts.service', 'artifacts.accept_upstream_feedback'];

export default function SettingsPage() {
  const [settings, setSettings] = useState([]);
  const [diagnostics, setDiagnostics] = useState(null);
  const [readiness, setReadiness] = useState([]);
  const [email, setEmail] = useState(null);
  const [rules, setRules] = useState([]);
  const [backups, setBackups] = useState(null);
  const [editRule, setEditRule] = useState(null);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [confirmNode, ask] = useConfirm();

  async function load() {
    try {
      const [s, r, b] = await Promise.all([api.getSettings(), api.getNotificationRules(), api.getBackups().catch(() => null)]);
      setSettings(s.settings || []); setDiagnostics(s.diagnostics || null); setReadiness(s.readiness || []);
      setEmail(s.email || null); setRules(r.rules || []); setBackups(b); setError('');
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { load(); }, []);
  const alertTo = settings.find((s) => s.key === 'alerts.email_to')?.value || '';
  const baseDomain = diagnostics?.baseDomain && !diagnostics.baseDomain.startsWith('(')
    ? diagnostics.baseDomain : '';
  function flash(m) { setMsg(m); setTimeout(() => setMsg(''), 3000); }

  function removeRule(rule) {
    ask({
      title: 'Delete this notification rule?',
      danger: true,
      confirmLabel: 'Delete Rule',
      body: (
        <>
          <p>Astrodock will stop sending <b>{rule.name || rule.channel}</b> anywhere. Whatever this
            rule was watching still happens — you just won't hear about it.</p>
          <p className="hint">With no rules at all, Astrodock falls back to emailing your alert
            address about health and deploy problems.</p>
        </>
      ),
      onConfirm: async () => {
        try { await api.deleteNotificationRule(rule.id); await load(); } catch (err) { setError(err.message); }
      }
    });
  }
  async function toggleRule(rule) {
    try { await api.updateNotificationRule(rule.id, { enabled: !rule.enabled }); await load(); } catch (err) { setError(err.message); }
  }
  async function testRule(rule) {
    setError('');
    try { const { result } = await api.testNotification({ channel: rule.channel, target: rule.target }); flash(result.status === 'sent' ? `Test sent via ${rule.channel} → ${result.target}` : `Test ${result.status}: ${result.error || 'no recipient'}`); }
    catch (err) { setError(err.message); }
  }


  return (
    <>
      {confirmNode}
    <div className="settings-page">
      <PageHeader
        title="Settings"
        description="Platform-wide configuration: alerts, email, security, backups and updates."
      />
      {error && <div className="error">{error}</div>}
      {msg && <div className="provision-banner"><strong>{msg}</strong></div>}

      {/* readiness */}
      {readiness.length > 0 && (
        <div className="ready-grid">
          {readiness.map((c) => (
            <div className={`rcard ${c.ok ? 'ok' : (c.level === 'critical' ? 'crit' : 'warn')}`} key={c.key}>
              <span className={`led ${c.ok ? 'ok' : (c.level === 'critical' ? 'crit' : 'warn')}`} />
              <span>{c.message}</span>
            </div>
          ))}
        </div>
      )}

      <SettingsGroup
        title="Instance"
        description="What this instance is called, so it can be told apart from any other you run."
        keys={['platform.instance_name']}
        settings={settings}
        onSave={api.updateSettings}
        // The name is in the tab, the top bar and every page, read at load.
        onSaved={() => { load(); window.location.reload(); }}
      />

      <AboutSection diagnostics={diagnostics} />

      {/* Notifications */}
      <section className="set-section">
        <div className="sec-head"><div><h2>Notifications</h2><p>What Astrodock tells you about, and how. With no rules, it emails the alert address for health &amp; deploy events at warning+.</p></div><button className="primary" onClick={() => setEditRule({})}>+ Add Rule</button></div>
        {rules.length === 0 ? <EmptyState icon="settings" title="No Custom Rules"
          body="Astrodock already emails the alert address about health and deploy problems. Add a rule to send somewhere else — a Slack or Discord webhook, a second address — or to change what counts as worth telling you about." /> : (
          <table className="data-table">
            <thead><tr><th>Name</th><th>How</th><th>Where</th><th>About</th><th>Min Sev.</th><th>On</th><th></th></tr></thead>
            <tbody>
              {rules.map((rule, i) => (
                <tr key={rule.id || `implicit-${i}`}>
                  <td><strong>{rule.name || '—'}</strong>{rule.implicit && <span className="pill" style={{ marginLeft: 6 }}>Built-In</span>}</td>
                  <td>{cap(rule.channel)}</td>
                  <td><code>{rule.channel === 'email' ? rule.target?.to : rule.channel === 'push' ? pushWhere(rule.target?.users) : rule.target?.url}</code></td>
                  <td>{(rule.categories && rule.categories.length) ? rule.categories.map(cap).join(', ') : 'All'}</td>
                  <td>{cap(rule.minSeverity)}</td>
                  <td>{rule.implicit ? <span className="chip ok">Always</span> : <span className={`mini-toggle ${rule.enabled ? 'on' : ''}`} onClick={() => toggleRule(rule)} title="Turn On/Off" />}</td>
                  <td className="actions">
                    <button onClick={() => testRule(rule)}>Test</button>
                    {!rule.implicit && <button onClick={() => setEditRule(rule)}>Edit</button>}
                    {!rule.implicit && <button className="danger" onClick={() => removeRule(rule)}>Delete</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {/* Email */}
      <section className="set-section">
        <div className="sec-head">
          <div>
            <h2>Email</h2>
            <p>How Astrodock sends you alerts. Nothing signs in by email, so leaving this unset only means alerts stay in the dashboard.</p>
          </div>
          {email && <span className={`chip ${email.usable ? 'ok' : 'warn'}`}>{email.usable ? `Via ${email.provider === 'smtp' ? 'SMTP' : cap(email.provider)}` : 'Not Set Up'}</span>}
        </div>
        <div className="field-panel" style={{ padding: '20px 22px' }}>
          <EmailSetup initial={email} onSaved={load} testTo={alertTo} />
        </div>
      </section>

      <SettingsGroup
        title="Your Main Address"
        description={`Everything Astrodock hosts sits on a subdomain — the dashboard, sign-in, each app. ${baseDomain || 'Your domain'} with nothing in front of it is separate, and answers nothing until you point it at an app here.`}
        keys={SITE_KEYS}
        settings={settings}
        onSave={api.updateSettings}
        onSaved={load}
      >
        <div className="field">
          <div className="lab">
            <b>Before This Works</b>
            <span className="desc">
              A wildcard DNS record does not cover the address itself: <code>*.{baseDomain || 'example.com'}</code> matches
              <code> www.{baseDomain || 'example.com'}</code> but not <code>{baseDomain || 'example.com'}</code>. Add an
              <b> A record</b> for <code>{baseDomain || 'your domain'}</code> pointing at this server, or the address stays
              unreachable and no certificate can be issued for it.
            </span>
          </div>
          <div className="ctl">
            {diagnostics?.publicIp
              ? <code>{diagnostics.publicIp}</code>
              : <span style={{ color: 'var(--text-3)', fontSize: 13 }}>Server IP Not Set</span>}
          </div>
        </div>
      </SettingsGroup>

      <SettingsGroup
        title="Alerts"
        description="Where alerts go when a rule does not name its own recipient, and how full the disk gets before Astrodock says something."
        keys={ALERT_KEYS}
        settings={settings}
        onSave={api.updateSettings}
        onSaved={load}
      />

      <SettingsGroup
        title="Security"
        description="Applies to everyone who signs in to this dashboard."
        keys={SECURITY_KEYS}
        settings={settings}
        onSave={api.updateSettings}
        onSaved={load}
      />

      <SettingsGroup
        title="Sign In with Google"
        description="Adds a Google button to this dashboard and to the sign-in page your apps share. Leaving the client ID blank turns it off everywhere. Google never creates a dashboard account: an operator has to exist already."
        keys={GOOGLE_KEYS}
        settings={settings}
        onSave={api.updateSettings}
        onSaved={load}
      >
        <div className="field">
          <div className="lab">
            <b>Redirect URIs</b>
            <span className="desc">
              Google matches these exactly, and a mismatch is the usual failure. Both go in the
              OAuth client under <b>Authorized redirect URIs</b>; leave <b>Authorized JavaScript
              origins</b> empty.
            </span>
          </div>
          <div className="ctl" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
            <code>https://admin.{baseDomain || 'example.com'}/admin/google/callback</code>
            <code>https://auth.{baseDomain || 'example.com'}/login/google/callback</code>
          </div>
        </div>
      </SettingsGroup>

      <SettingsGroup
        title="Sign In from Another System"
        description="Lets one system you already use, such as a company portal, open your apps for its own signed-in people. It signs a short-lived pass; this server checks it, creates the person as an end user if they are new, gives them that app, and signs them in without showing this sign-in page. Only trust a system whose own sign-in you trust. Leaving any field blank turns this off."
        keys={LAUNCH_KEYS}
        settings={settings}
        onSave={api.updateSettings}
        onSaved={load}
      >
        <div className="field">
          <div className="lab">
            <b>Where Passes Go</b>
            <span className="desc">
              The other system posts a form field named <code>token</code> to this address, from the
              launcher address above. The pass is an HS256 JWT with <code>aud</code> set to
              {' '}<code>astrodock-launch</code>, <code>iss</code> set to the launcher name, and <code>email</code>,
              {' '}<code>name</code>, <code>app</code> (the app's slug), <code>jti</code>, and an <code>exp</code> no more than
              five minutes after <code>iat</code>.
            </span>
          </div>
          <div className="ctl" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
            <code>https://auth.{baseDomain || 'example.com'}/launch</code>
          </div>
        </div>
      </SettingsGroup>

      <MobileSection settings={settings} onSaved={load} />

      <SettingsGroup
        title="Feedback Triage"
        description="When a key is set, incoming feedback is read by a model that writes an internal note about what is likely wrong and drafts a reply for the person who reported it. Drafts are held until someone presses Send, per app. Blank turns this off everywhere."
        keys={AI_KEYS}
        settings={settings}
        onSave={api.updateSettings}
        onSaved={load}
      />

      <SettingsGroup
        title="Platform Updates"
        description="Only needed if the Astrodock image is in a private registry. The updater downloads a new version inside its own container, which cannot see a docker login done on the server, so it needs the credential here. Blank uses whatever the install put in .env."
        keys={REGISTRY_KEYS}
        settings={settings}
        onSave={api.updateSettings}
        onSaved={load}
      />

      <SettingsGroup
        title="Artifacts"
        description="Where artifacts are served, and the two switches only the project's own instances turn on."
        keys={ARTIFACT_KEYS}
        settings={settings}
        onSave={api.updateSettings}
        onSaved={load}
      />

      {/* Logs & privacy */}
      <SettingsGroup
        title="Logs & Privacy"
        description="What gets recorded, how long it is kept, and how much visitor data you store."
        keys={LOG_KEYS}
        settings={settings}
        onSave={api.updateSettings}
        onSaved={load}
      />
      <p className="store-note" style={{ marginTop: -22, marginBottom: 34 }}><b>Where this lives:</b> sign-ins, page visits, the audit trail, and deploy logs are in your database; app runtime logs sit on the server’s disk. Everything stays on your box. <span className="soon">Off-Box Forwarding Soon</span></p>

      <BackupsSection backups={backups} onChanged={load} />

      {/* System info */}
      {diagnostics && (
        <section className="set-section">
          <div className="sec-head"><div><h2>System Info</h2><p>Set when Astrodock was installed — read-only here, secrets masked.</p></div></div>
          <div className="diag">
            {Object.entries(diagnostics).map(([k, v]) => (
              <div className="drow" key={k}><label>{k}</label><div className="v">{typeof v === 'object' && v !== null ? Object.entries(v).map(([kk, vv]) => `${kk}: ${vv}`).join(' · ') : String(v)}</div></div>
            ))}
          </div>
        </section>
      )}

      <p className="store-note" style={{ marginTop: 8 }}><b>Coming soon:</b> lockdown mode (block public access while keeping the dashboard), and a danger zone (rotate keys, clear logs, remove all data) — these need backend work and land next.</p>

      {editRule && <RuleModal initial={editRule} onClose={() => setEditRule(null)} onSaved={() => { setEditRule(null); load(); }} />}
    </div>
    </>
  );
}
