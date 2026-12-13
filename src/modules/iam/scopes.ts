/**
 * The scope catalogue: every permission an admin can hold. One page of the admin area = one `view` scope; each action that changes
 * something has its own scope. A scope with `requires` is useless without that other scope, so the two always travel together.
 * Adding a scope = add a line here, map its routes in route-scopes.ts, and list it in the frontend nav if it is a page. No migration.
 */
export interface ScopeDef {
  scope: string;
  /** Heading the Teams screen groups it under (the admin page it belongs to). */
  group: string;
  label: string;
  description: string;
  requires?: string;
}

const page = (group: string, scope: string, description: string): ScopeDef => ({ scope, group, label: 'View', description });
const action = (group: string, scope: string, requires: string, label: string, description: string): ScopeDef => ({ scope, group, label, description, requires });

export const SCOPES: readonly ScopeDef[] = [
  page('Overview', 'overview.view', 'See the dashboard numbers'),

  page('Product approvals', 'approvals.view', 'See products waiting for review'),
  action('Product approvals', 'approvals.decide', 'approvals.view', 'Approve or reject', 'Approve or reject products'),

  page('Lodge approvals', 'lodge_approvals.view', 'See lodges waiting for review'),
  action('Lodge approvals', 'lodge_approvals.decide', 'lodge_approvals.view', 'Approve or reject', 'Approve or reject lodges'),

  page('Escrow', 'escrow.view', 'See lodge escrows and disputes'),
  action('Escrow', 'escrow.resolve', 'escrow.view', 'Resolve', 'Decide disputes and retry refunds'),

  page('Verifications', 'verifications.view', 'See ID checks'),
  action('Verifications', 'verifications.decide', 'verifications.view', 'Decide', 'Approve, reject and delete ID photos'),

  page('Roommates', 'roommates.view', 'See roommate posts waiting for review'),
  action('Roommates', 'roommates.decide', 'roommates.view', 'Approve or reject', 'Approve or reject roommate posts'),

  page('Reports', 'reports.view', 'See reports from users'),
  action('Reports', 'reports.decide', 'reports.view', 'Dismiss or take down', 'Close reports and take content down'),

  page('Locations', 'locations.view', 'See the locations tree'),
  action('Locations', 'locations.manage', 'locations.view', 'Manage', 'Add, rename and switch locations on or off'),

  page('Businesses', 'businesses.view', 'See stores'),
  action('Businesses', 'businesses.moderate', 'businesses.view', 'Moderate', 'Approve, suspend, ban and restore stores'),

  page('Refunds', 'refunds.view', 'See refunds and look up orders'),
  action('Refunds', 'refunds.decide', 'refunds.view', 'Decide', 'Decide refunds and refund an order directly'),

  page('Catalogue', 'catalogue.view', 'See categories and sub-categories'),
  action('Catalogue', 'catalogue.manage', 'catalogue.view', 'Manage', 'Create, edit, reorder and delete categories'),

  page('Money', 'money.view', 'See balances, withdrawals and the ledger'),
  action('Money', 'money.decide', 'money.view', 'Decide withdrawals', 'Approve or reject withdrawals'),

  page('Payout controls', 'payouts.view', 'See freezes, fees, questions and sellers'),
  action('Payout controls', 'payouts.manage', 'payouts.view', 'Manage', 'Freeze payouts, set fees, edit security questions, unlock PINs'),

  page('Audit log', 'audit.view', 'Read the audit log'),

  page('Settings', 'settings.view', 'See platform settings'),
  action('Settings', 'settings.manage', 'settings.view', 'Change', 'Change platform settings'),

  page('Paystack', 'paystack.view', 'See the Paystack connection'),
  action('Paystack', 'paystack.manage', 'paystack.view', 'Manage keys', 'Test and replace the Paystack keys'),

  page('Users', 'users.view', 'Look up a person: profile, referrals, store, withdrawals and devices'),
  action('Users', 'users.disable', 'users.view', 'Switch accounts off or on', 'Disable and re-enable accounts'),
  action('Users', 'users.reset', 'users.view', 'Send password resets', 'Email a person a password reset link'),

  page('Notifications', 'notifications.view', 'See messages sent to users and whether push is working'),
  action('Notifications', 'notifications.send', 'notifications.view', 'Send', 'Send a notification to a person or a group of users'),

  page('Referrals', 'referrals.view', 'See referral codes, signups and numbers'),

  page('Teams', 'team.view', 'See teammates and what they can do'),
  action('Teams', 'team.manage', 'team.view', 'Manage', 'Change what teammates can do, or switch them off'),
];

export const ALL_SCOPES: readonly string[] = SCOPES.map((s) => s.scope);
const BY_SCOPE = new Map(SCOPES.map((s) => [s.scope, s]));

export const isScope = (value: string): boolean => BY_SCOPE.has(value);

/**
 * Sorted, de-duplicated, with every required scope added (granting "Approve" also grants "View").
 * Unknown names are returned in `unknown` so the caller can answer 400 instead of silently dropping them.
 */
export function normalizeScopes(input: readonly string[]): { scopes: string[]; unknown: string[] } {
  const out = new Set<string>();
  const unknown: string[] = [];
  for (const s of input) {
    const def = BY_SCOPE.get(s);
    if (!def) {
      unknown.push(s);
      continue;
    }
    out.add(s);
    if (def.requires) out.add(def.requires);
  }
  return { scopes: [...out].sort(), unknown };
}

/** Switching a scope off also switches off the scopes that depend on it (turning "View" off turns "Approve" off). */
export function withoutScopes(have: readonly string[], remove: readonly string[]): string[] {
  const gone = new Set(remove);
  let changed = true;
  while (changed) {
    changed = false;
    for (const def of SCOPES) {
      if (def.requires && gone.has(def.requires) && !gone.has(def.scope)) {
        gone.add(def.scope);
        changed = true;
      }
    }
  }
  return have.filter((s) => !gone.has(s));
}
