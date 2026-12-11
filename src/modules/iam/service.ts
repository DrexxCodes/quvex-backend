import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import type { AuthContext } from '../auth/types.js';
import { iamRepository } from './repository.js';
import { SCOPES, normalizeScopes, withoutScopes } from './scopes.js';
import type { TeamMember } from './types.js';

const actorOf = (auth: AuthContext) => ({ id: auth.userId, email: auth.email });
const catalog = () => SCOPES.map((s) => ({ scope: s.scope, group: s.group, label: s.label, description: s.description, requires: s.requires ?? null }));

/** Valid names only, with every required scope added (Approve brings View). */
function clean(input: readonly string[]): string[] {
  const { scopes, unknown } = normalizeScopes(input);
  if (unknown.length) throw badRequest('Unknown scope', { unknown });
  return scopes;
}

/** Valid names only, exactly as given: used for what to revoke, where adding required scopes would revoke too much. */
function known(input: readonly string[]): string[] {
  const unknown = normalizeScopes(input).unknown;
  if (unknown.length) throw badRequest('Unknown scope', { unknown });
  return [...new Set(input)];
}

/**
 * Who may change whom:
 *  - Adding and removing admins is for super admins only.
 *  - Super admins can never be edited here (they are made, and unmade, with the make-admin script), and nobody edits their own access.
 *  - A teammate with `team.manage` can only hand out or take away scopes they hold themselves, so nobody can grant more than they have.
 */
export const iamService = {
  me(auth: AuthContext) {
    const a = auth.admin;
    return { userId: auth.userId, email: auth.email, isSuper: a?.isSuper ?? false, active: a?.active ?? false, scopes: a?.scopes ?? [], catalog: catalog() };
  },

  async list(): Promise<{ items: TeamMember[] }> {
    return { items: await iamRepository.list() };
  },

  async add(auth: AuthContext, input: { email: string; scopes: string[] }): Promise<TeamMember> {
    if (!auth.admin?.isSuper) throw forbidden('Only a super admin can add admins');
    const result = await iamRepository.add(actorOf(auth), input.email, clean(input.scopes));
    if (result.ok) return result.member;
    if (result.reason === 'not_found') throw notFound('No account with that email. They need to sign up first.');
    if (result.reason === 'already_admin') throw conflict('That person is already an admin');
    throw conflict('Only buyer accounts can join the team. This account owns a store.');
  },

  async update(auth: AuthContext, userId: string, patch: { scopes?: string[] | undefined; grant?: string[] | undefined; revoke?: string[] | undefined; active?: boolean | undefined }): Promise<TeamMember> {
    const actor = auth.admin!;
    if (userId === auth.userId) throw forbidden('You cannot change your own access');
    const target = await iamRepository.get(userId);
    if (!target) throw notFound('That person is not on the team');
    if (target.isSuper) throw forbidden('A super admin cannot be changed here');

    let next: string[] | undefined;
    if (patch.scopes) next = clean(patch.scopes);
    else if (patch.grant || patch.revoke) next = clean([...withoutScopes(target.scopes, known(patch.revoke ?? [])), ...(patch.grant ?? [])]);

    let added: string[] = [];
    let removed: string[] = [];
    if (next) {
      added = next.filter((s) => !target.scopes.includes(s));
      removed = target.scopes.filter((s) => !next!.includes(s));
      if (!actor.isSuper) {
        const beyond = [...added, ...removed].filter((s) => !actor.scopes.includes(s));
        if (beyond.length) throw new AppError(403, 'FORBIDDEN', 'You can only change scopes you hold yourself', { scopes: beyond });
      }
    }
    if (!next && patch.active === undefined) return target;

    const member = await iamRepository.update(actorOf(auth), userId, { ...(next ? { scopes: next } : {}), ...(patch.active !== undefined ? { active: patch.active } : {}) }, {
      ...(added.length ? { added } : {}),
      ...(removed.length ? { removed } : {}),
      ...(patch.active !== undefined ? { active: patch.active } : {}),
    });
    if (!member) throw notFound('That person is not on the team');
    return member;
  },

  async remove(auth: AuthContext, userId: string): Promise<{ ok: true }> {
    if (!auth.admin?.isSuper) throw forbidden('Only a super admin can remove admins');
    if (userId === auth.userId) throw forbidden('You cannot remove yourself');
    const target = await iamRepository.get(userId);
    if (!target) throw notFound('That person is not on the team');
    if (target.isSuper) throw forbidden('A super admin cannot be removed here');
    if (!(await iamRepository.remove(actorOf(auth), userId))) throw notFound('That person is not on the team');
    return { ok: true };
  },
};
