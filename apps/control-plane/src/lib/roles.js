'use strict';

// Operator roles — who may use the dashboard, and to what extent.
//
// Deliberately expressed in the SAME vocabulary as agent-key scopes (lib/scopes),
// so authorization is one question with one answer rather than two parallel
// systems that drift. A route asks "does this caller hold env:write"; whether the
// caller is a person or a key is not its concern.
//
// Distinct from `app_access`, which says which APPS a person may sign in to. The
// two are independent: an owner with no app_access cannot sign into an app, and an
// end user with app_access has no dashboard at all. See AUTH_DESIGN.md.

const { ALL, OWNER_ONLY } = require('./scopes');

const ROLES = {
  owner: {
    label: 'Owner',
    description: 'Full control, including ownership, access keys and the server terminal. Cannot be locked out.',
    scopes: ALL
  },
  admin: {
    label: 'Admin',
    description: 'Everything except transferring ownership, running commands on the server, and downloading or restoring backups.',
    // server:exec is root on the host, and a restore runs any SQL as the database
    // superuser (a way to owner). Both stay with the owner.
    scopes: ALL.filter((s) => !OWNER_ONLY.includes(s))
  },
  operator: {
    label: 'Operator',
    description: 'Apps, deploys, configuration, runtime and logs. No user or key management, and no backups.',
    // backups:write is withheld because a restore runs arbitrary SQL and a backup
    // file holds every password hash: either one is a path to owner.
    scopes: ALL.filter((s) => !['users:write', 'tokens:write', 'platform:write', 'settings:write', 'backups:write', 'backups:restore', 'apps:delete', 'exec', 'server:exec', 'artifacts:admin']
      .includes(s))
  },
  // A person on the hosted artifacts service: makes and shares artifacts, and
  // nothing else. Set up by the hosted service (routes/fleet.js), never in the
  // dashboard's role picker for a self-hosted install.
  creator: {
    label: 'Creator',
    description: 'Their own artifacts only. Used by the hosted artifacts service.',
    scopes: ['artifacts:read', 'artifacts:write']
  },
  viewer: {
    label: 'Viewer',
    // The audit trail is included on purpose: it is how an operator understands
    // their own platform, and withholding it would make the role near-useless
    // while protecting nothing a viewer cannot infer from apps and deploys.
    description: 'Read-only, including the audit trail.',
    scopes: ALL.filter((s) => s.endsWith(':read'))
  }
};

const ORDER = ['viewer', 'operator', 'admin', 'owner'];

function isOperator(user) {
  return !!(user && user.operatorRole && ROLES[user.operatorRole]);
}

function scopesFor(role) {
  return (ROLES[role] && ROLES[role].scopes) || [];
}

function rank(role) {
  const i = ORDER.indexOf(role);
  return i === -1 ? -1 : i;
}

/** Can `actor` modify `target`'s account? Ownership is the line that matters. */
function canManageUser(actor, target) {
  if (!actor) return { ok: false, reason: 'Not signed in.' };
  // Only an owner may touch an owner — including demoting one.
  if (target.operatorRole === 'owner' && actor.role !== 'owner') {
    return { ok: false, reason: 'Only an owner can change another owner.' };
  }
  // Managing operators at all requires being at least an admin.
  if (target.operatorRole && rank(actor.role) < rank('admin')) {
    return { ok: false, reason: 'Only admins and owners can manage operator accounts.' };
  }
  return { ok: true };
}

/**
 * Agent keys may manage END USERS, never operators — and never the human whose
 * authority the key is acting under, so a key cannot be used to alter or lock out
 * its own principal. See AUTH_DESIGN.md.
 */
function keyCanManageUser(auth, target) {
  if (target.operatorRole) {
    return { ok: false, reason: 'Access keys cannot manage operator accounts, only end users.' };
  }
  if (auth.authorizedByUserId && target.id === auth.authorizedByUserId) {
    return { ok: false, reason: 'An access key cannot modify the account it is authorised under.' };
  }
  return { ok: true };
}

/**
 * Giving an account one more app is the one change a key may ask for on an
 * account it cannot otherwise manage (an operator, or its own principal). It
 * adds a sign-in and takes nothing away, so it cannot lock anyone out. It always
 * waits for a person's approval, and the person approving must be someone who
 * could make the change from the dashboard (routes/admin-users).
 * Returns true when the grant needs that path.
 */
function keyGrantNeedsPerson(auth, target) {
  return !keyCanManageUser(auth, target).ok;
}

module.exports = { ROLES, ORDER, isOperator, scopesFor, rank, canManageUser, keyCanManageUser, keyGrantNeedsPerson };
