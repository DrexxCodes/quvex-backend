/**
 * Which scope each admin route needs. This table is the whole access policy for /admin: a hook (plugins/scopes.ts) reads it on every
 * request, and the server refuses to start if an /admin route is missing here, so a new admin route cannot ship unprotected.
 * Keys are "METHOD /pattern" exactly as the route is declared.
 */
export const ROUTE_SCOPES: Readonly<Record<string, string>> = {
  'GET /admin/summary': 'overview.view',

  'GET /admin/users': 'users.view',
  'GET /admin/users/:id/withdrawals': 'users.view',
  'POST /admin/users/:id/disable': 'users.disable',
  'POST /admin/users/:id/enable': 'users.disable',
  'POST /admin/users/:id/password-reset': 'users.reset',

  'GET /admin/notifications/status': 'notifications.view',
  'GET /admin/notifications/sent': 'notifications.view',
  'POST /admin/notifications/send': 'notifications.send',

  'GET /admin/approvals/products': 'approvals.view',
  'GET /admin/approvals/products/:id': 'approvals.view',
  'POST /admin/approvals/products/:id/approve': 'approvals.decide',
  'POST /admin/approvals/products/:id/reject': 'approvals.decide',

  'GET /admin/approvals/lodges': 'lodge_approvals.view',
  'GET /admin/approvals/lodges/:id': 'lodge_approvals.view',
  'POST /admin/approvals/lodges/:id/approve': 'lodge_approvals.decide',
  'POST /admin/approvals/lodges/:id/reject': 'lodge_approvals.decide',

  'GET /admin/escrows': 'escrow.view',
  'POST /admin/escrows/:id/resolve': 'escrow.resolve',
  'POST /admin/escrows/:id/retry-refund': 'escrow.resolve',

  'GET /admin/verifications': 'verifications.view',
  'GET /admin/verifications/:id': 'verifications.view',
  'POST /admin/verifications/:id/approve': 'verifications.decide',
  'POST /admin/verifications/:id/reject': 'verifications.decide',
  'POST /admin/verifications/:id/delete-documents': 'verifications.decide',

  'GET /admin/roommates': 'roommates.view',
  'GET /admin/roommates/:id': 'roommates.view',
  'POST /admin/roommates/:id/approve': 'roommates.decide',
  'POST /admin/roommates/:id/reject': 'roommates.decide',

  'GET /admin/reports': 'reports.view',
  'GET /admin/reports/:id/chat': 'reports.view',
  'POST /admin/reports/:id': 'reports.decide',

  'GET /admin/locations': 'locations.view',
  'POST /admin/locations': 'locations.manage',
  'PATCH /admin/locations/:id': 'locations.manage',

  'GET /admin/businesses': 'businesses.view',
  'GET /admin/businesses/:id': 'businesses.view',
  'POST /admin/businesses/:id/approve': 'businesses.moderate',
  'POST /admin/businesses/:id/suspend': 'businesses.moderate',
  'POST /admin/businesses/:id/ban': 'businesses.moderate',
  'POST /admin/businesses/:id/restore': 'businesses.moderate',
  'GET /admin/businesses/:id/reviews': 'businesses.view',
  'POST /admin/reviews/:id/remove': 'businesses.moderate',

  'GET /admin/refunds': 'refunds.view',
  'GET /admin/orders/lookup': 'refunds.view',
  'POST /admin/refunds/:id/decision': 'refunds.decide',
  'POST /admin/orders/:id/refund': 'refunds.decide',

  'GET /admin/catalogue/categories': 'catalogue.view',
  'POST /admin/catalogue/categories': 'catalogue.manage',
  'PUT /admin/catalogue/categories/order': 'catalogue.manage',
  'POST /admin/catalogue/recount': 'catalogue.manage',
  'PATCH /admin/catalogue/categories/:id': 'catalogue.manage',
  'DELETE /admin/catalogue/categories/:id': 'catalogue.manage',
  'POST /admin/catalogue/categories/:id/sub-categories': 'catalogue.manage',
  'PUT /admin/catalogue/categories/:id/sub-categories/order': 'catalogue.manage',
  'PATCH /admin/catalogue/sub-categories/:id': 'catalogue.manage',
  'DELETE /admin/catalogue/sub-categories/:id': 'catalogue.manage',

  'GET /admin/money/summary': 'money.view',
  'GET /admin/money/withdrawals': 'money.view',
  'GET /admin/money/ledger': 'money.view',
  'POST /admin/money/withdrawals/:id/approve': 'money.decide',
  'POST /admin/money/withdrawals/:id/reject': 'money.decide',

  'GET /admin/payouts/freezes': 'payouts.view',
  'GET /admin/payouts/fees': 'payouts.view',
  'GET /admin/payouts/questions': 'payouts.view',
  'GET /admin/payouts/sellers': 'payouts.view',
  'POST /admin/payouts/freezes': 'payouts.manage',
  'POST /admin/payouts/freezes/:id/lift': 'payouts.manage',
  'PUT /admin/payouts/fees': 'payouts.manage',
  'POST /admin/payouts/questions': 'payouts.manage',
  'PATCH /admin/payouts/questions/:id': 'payouts.manage',
  'POST /admin/payouts/sellers/:id/unlock-pin': 'payouts.manage',

  'GET /admin/audit': 'audit.view',

  'GET /admin/settings': 'settings.view',
  'PATCH /admin/settings': 'settings.manage',

  'GET /admin/paystack': 'paystack.view',
  'POST /admin/paystack/test': 'paystack.manage',
  'PUT /admin/paystack/keys': 'paystack.manage',

  'GET /admin/referrals': 'referrals.view',
  'GET /admin/referrals/:id': 'referrals.view',
  'GET /admin/referrals/:id/signups': 'referrals.view',

  'GET /admin/team': 'team.view',
  'POST /admin/team': 'team.manage',
  'PATCH /admin/team/:userId': 'team.manage',
  'DELETE /admin/team/:userId': 'team.manage',
};

/** HEAD is served by the GET route, so it needs the same scope. */
export const scopeForRoute = (method: string, url: string): string | undefined => ROUTE_SCOPES[`${method === 'HEAD' ? 'GET' : method} ${url}`];
