import { useState, useEffect } from 'react';
import { useParams, Link } from 'react-router-dom';
import * as api from '../lib/api';
import PageHeader from '../components/PageHeader';
import ProofPrompt from '../components/ProofPrompt';
import NeedsFactorNotice from '../components/NeedsFactorNotice';
import { useInstanceName } from '../lib/instance';

// What an access key asked to do beyond its own app: create an app, put an app
// at a custom domain, or give an app someone who already has an account. The
// agent waits until this is approved or declined. See lib/approvals.js.

const KINDS = {
  'app.create': 'Create an App',
  'domain.add': 'Add a Custom Domain',
  'user.access': 'Give an App an Existing Person',
  'app.google_signup': 'Allow Sign-Up with Google',
  'app.connect_repo': 'Connect a Repository'
};

function Row({ label, children }) {
  return (
    <div className="field">
      <div className="lab"><b>{label}</b></div>
      <div className="ctl ctl-text">{children}</div>
    </div>
  );
}

function Details({ a }) {
  const d = a.details || {};
  if (a.kind === 'app.create') {
    return (
      <>
        <Row label="App">{d.name} ({d.slug})</Row>
        {d.subdomain && <Row label="Address">{d.subdomain}</Row>}
        <Row label="Database">{d.database || 'none'}</Row>
        <Row label="File Storage">{d.storage || 'none'}</Row>
        {d.githubRepo && <Row label="Repository">{d.githubRepo}</Row>}
        {Array.isArray(d.env) && <Row label="Settings It Needs">{d.env.length ? d.env.map((v) => v.key).join(', ') : 'None'}</Row>}
        <Row label="Your Access">Approving also lets you sign in to it.</Row>
      </>
    );
  }
  if (a.kind === 'domain.add') {
    return (
      <>
        <Row label="App">{d.app}</Row>
        <Row label="Domain">{d.hostname}</Row>
      </>
    );
  }
  if (a.kind === 'user.access') {
    return (
      <>
        <Row label="App">{d.app}</Row>
        <Row label="Person">{d.name ? `${d.name}, ${d.email}` : d.email}</Row>
        <Row label="Their Other Apps">{d.otherApps || 0}</Row>
        <Row label="What This Means">The app learns who they are the next time they sign in to it.</Row>
      </>
    );
  }
  if (a.kind === 'app.connect_repo') {
    return (
      <>
        <Row label="App">{d.app}</Row>
        <Row label="Repository">{d.repo}</Row>
        <Row label="Connected Now">{d.current || 'None'}</Row>
        <Row label="What This Means">The app is built from that repository, using the platform's GitHub access, so its code can be read through the app.</Row>
      </>
    );
  }
  if (a.kind === 'app.google_signup') {
    return (
      <>
        <Row label="App">{d.app}</Row>
        <Row label="What This Means">Anyone with a Google account can sign up to this app, and anyone who already has an account here joins it by signing in with Google.</Row>
      </>
    );
  }
  return null;
}

// What became of a request, from its stored status. An approval that expired
// after a person approved it was approved and never used by the agent.
function outcomeOf(a) {
  if (a.status === 'used') return { label: 'Approved, Done', cls: 'running' };
  if (a.status === 'approved') return { label: 'Approved, Not Used Yet', cls: 'running' };
  if (a.status === 'denied') return { label: 'Declined', cls: 'down' };
  if (a.status === 'expired' && a.decidedAt) return { label: 'Approved, Never Used', cls: 'stopped' };
  if (a.status === 'expired') return { label: 'Expired, No Answer', cls: 'stopped' };
  return { label: 'Waiting', cls: 'stopped' };
}

function when(t) {
  return t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
}

function who(p) {
  return p ? (p.name || p.email) : '';
}

// A pending `astrodock login`, as the Approvals page lists it. Opening it is the
// only way to decide it: /connect/<code> shows the whole request and asks for a
// passkey or authenticator code.
function signInTitle(l) {
  return `Agent Sign-In from ${l.computer || 'an Unnamed Computer'}`;
}

function signInOutcome(l) {
  if (l.status === 'consumed') return { label: 'Approved, Key Collected', cls: 'running' };
  if (l.status === 'approved') return { label: 'Approved, Not Collected Yet', cls: 'running' };
  if (l.status === 'denied') return { label: 'Declined', cls: 'down' };
  if (l.status === 'expired' && l.decidedAt) return { label: 'Approved, Never Collected', cls: 'stopped' };
  if (l.status === 'expired') return { label: 'Expired, No Answer', cls: 'stopped' };
  return { label: 'Waiting', cls: 'stopped' };
}

function Pending() {
  const name = useInstanceName();
  const [list, setList] = useState(null);
  const [history, setHistory] = useState(null);
  const [logins, setLogins] = useState(null);
  const [loginHistory, setLoginHistory] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api.getApprovals().then((d) => setList(d.approvals || [])).catch((e) => setError(e.message));
    api.getApprovalHistory().then((d) => setHistory(d.approvals || [])).catch((e) => setError(e.message));
    // Sign-ins are for people who can give out keys. Anyone else sees none.
    api.getCliLogins().then((d) => setLogins(d.logins || [])).catch(() => setLogins([]));
    api.getCliLoginHistory().then((d) => setLoginHistory(d.logins || [])).catch(() => setLoginHistory([]));
  }, []);
  const waiting = list && logins ? list.length + logins.length : null;
  // One history, newest first: approvals and sign-ins side by side.
  const past = history && loginHistory
    ? [
      ...history.map((a) => ({ type: 'approval', at: a.createdAt, a })),
      ...loginHistory.map((l) => ({ type: 'login', at: l.createdAt, l }))
    ].sort((x, y) => new Date(y.at) - new Date(x.at))
    : null;
  return (
    <div className="settings-page">
      <PageHeader title="Approvals" description={`What your agents asked for on ${name}: a key from astrodock login, or something beyond the app their key is for.`} />
      {error && <div className="error">{error}</div>}

      <div className="sec-head"><div><h2>Waiting</h2></div></div>
      {waiting === 0 && <p className="hint">Nothing is waiting.</p>}
      {waiting > 0 && (
        <div className="field-panel">
          {logins.map((l) => (
            <div className="field" key={l.userCode}>
              <div className="lab">
                <b>{signInTitle(l)}</b>
                <span className="desc">
                  Check code <code>{l.checkCode}</code>. Folder {l.folder || 'not given'}.
                  {l.app ? ` App ${l.app.name} (${l.app.slug}).` : ' No app.json.'} Asked {when(l.createdAt)}.
                </span>
              </div>
              <div className="ctl"><Link to={`/connect/${l.userCode}`}>Review</Link></div>
            </div>
          ))}
          {list.map((a) => (
            <div className="field" key={a.id}>
              <div className="lab"><b>{a.summary}</b><span className="desc">Asked by key "{a.tokenName}", {when(a.createdAt)}</span></div>
              <div className="ctl"><Link to={`/approve/${a.id}`}>Review</Link></div>
            </div>
          ))}
        </div>
      )}

      <div className="sec-head approvals-history-head"><div><h2>History</h2><p>Requests that were answered or expired, newest first.</p></div></div>
      {past && !past.length && <p className="hint">No past requests yet.</p>}
      {past && past.length > 0 && (
        <table className="data-table approvals-history">
          <thead><tr><th>Request</th><th>From</th><th>Outcome</th><th>Decided By</th><th>Asked</th></tr></thead>
          <tbody>
            {past.map(({ type, a, l }) => {
              if (type === 'login') {
                const o = signInOutcome(l);
                return (
                  <tr key={`login-${l.userCode}`}>
                    <td><Link to={`/connect/${l.userCode}`}>{signInTitle(l)}</Link><div className="approvals-kind">Agent Sign-In{l.app ? `, ${l.app.name}` : ''}</div></td>
                    <td>{l.folder || l.computer || 'Not given'}</td>
                    <td><span className={`statusbadge ${o.cls}`}>{o.label}</span></td>
                    <td>{l.decidedBy ? <>{who(l.decidedBy)}<div className="approvals-kind">{when(l.decidedAt)}</div></> : <span className="approvals-kind">Nobody</span>}</td>
                    <td>{when(l.createdAt)}</td>
                  </tr>
                );
              }
              const o = outcomeOf(a);
              return (
                <tr key={a.id}>
                  <td><Link to={`/approve/${a.id}`}>{a.summary}</Link><div className="approvals-kind">{KINDS[a.kind] || a.kind}</div></td>
                  <td>{a.tokenName}</td>
                  <td><span className={`statusbadge ${o.cls}`}>{o.label}</span></td>
                  <td>{a.decidedBy ? <>{who(a.decidedBy)}<div className="approvals-kind">{when(a.decidedAt)}</div></> : <span className="approvals-kind">Nobody</span>}</td>
                  <td>{when(a.createdAt)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

export default function ApprovePage() {
  const name = useInstanceName();
  const { id } = useParams();
  const [a, setA] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!id) return;
    api.getApproval(id).then((d) => setA(d.approval)).catch((e) => setError(e.message));
  }, [id]);

  if (!id) return <Pending />;
  if (error && !a) return <div className="settings-page"><PageHeader title="Approval" /><div className="error">{error}</div></div>;
  if (!a) return <div className="settings-page"><p className="hint">Loading…</p></div>;

  async function approve(proof) {
    const r = await api.approveApproval(a.id, proof);
    setA(r.approval);
  }
  async function deny() {
    setError('');
    try { setA((await api.denyApproval(a.id)).approval); }
    catch (e) { setError(e.message); }
  }

  const pending = a.status === 'pending';
  const outcome = {
    approved: 'Approved. The agent can go ahead; you can close this tab.',
    denied: 'Declined. The agent has been told no.',
    used: 'Approved and done.',
    expired: a.decidedAt
      ? 'Approved, but the agent did not use it before it expired.'
      : 'This request expired. If the agent still needs it, it will ask again.'
  }[a.status];

  return (
    <div className="settings-page">
      <PageHeader title={`${KINDS[a.kind] || 'Approval'} on ${name}`}
        description={`An agent using the key "${a.tokenName}" asked for this. It is waiting for your answer.`} />
      {error && <div className="error">{error}</div>}
      {pending && <NeedsFactorNotice />}

      <div className="field-panel">
        <Row label="Request">{a.summary}</Row>
        <Details a={a} />
        <Row label="Asked">{when(a.createdAt)}</Row>
        {!pending && <Row label="Outcome"><span className={`statusbadge ${outcomeOf(a).cls}`}>{outcomeOf(a).label}</span></Row>}
        {a.decidedAt && <Row label={a.status === 'denied' ? 'Declined By' : 'Approved By'}>{who(a.decidedBy) || 'Unknown'}, {when(a.decidedAt)}</Row>}
        {a.usedAt && <Row label="Used by the Agent">{when(a.usedAt)}</Row>}
      </div>

      {pending ? (
        <>
          <div className="sec-head" style={{ marginTop: 26 }}><div><h2>Confirm</h2><p>If you did not expect this, decline it, and look at what the agent is working on.</p></div></div>
          <ProofPrompt actionLabel="Approve" onProof={approve} target={`approval:${a.id}`} />
          <p style={{ marginTop: 14 }}>
            <button type="button" className="link-btn" onClick={deny}>Decline This Request</button>
          </p>
        </>
      ) : (
        <p className="hint" style={{ marginTop: 20 }}>{outcome} <Link to="/approve">All Approvals</Link></p>
      )}
    </div>
  );
}
