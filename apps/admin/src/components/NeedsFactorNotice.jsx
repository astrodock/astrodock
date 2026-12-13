import { useState, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import * as api from '../lib/api';

// Approving anything an agent asks for (a key from astrodock login, or an
// approval) needs a passkey or an authenticator app. An account with only a
// password used to find that out at the bottom of the page, under Confirm, with
// nothing to press. This says it first, with the way to fix it: Your Account's
// add-passkey flow, which comes back to this page afterward.
//
// `ownerOnly` limits it to the owner (the Overview notice).

export function addFactorPath(next) {
  const safe = typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') ? next : '';
  return `/account?add=passkey${safe ? `&next=${encodeURIComponent(safe)}` : ''}`;
}

export default function NeedsFactorNotice({ ownerOnly = false, where = 'request' }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [account, setAccount] = useState(null);
  useEffect(() => { api.getAccount().then(setAccount).catch(() => {}); }, []);

  if (!account || account.canApprove !== false) return null;
  if (ownerOnly && account.role !== 'owner') return null;

  const overview = where === 'overview';
  return (
    <div className="factor-notice">
      <p>
        <b>{overview ? 'You cannot approve anything yet.' : 'You cannot approve this yet.'}</b>{' '}
        {overview
          ? 'Approving what your agents ask for, such as a key from astrodock login, needs a passkey or an authenticator app. Your account has neither.'
          : 'Approving needs a passkey or an authenticator app, and your account has neither. Add one, and you come back to this page.'}
      </p>
      <button type="button" className="primary"
        onClick={() => navigate(addFactorPath(overview ? '/overview' : location.pathname + location.search))}>
        Add a Passkey
      </button>
    </div>
  );
}
