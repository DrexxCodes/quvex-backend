import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { isUniqueViolation } from '../../lib/sql.js';
import { auditRepository } from '../audit/repository.js';
import { locationsRepository as repo } from './repository.js';
import type { AdminLocation, LocationKind } from './types.js';

const PARENT_OF: Record<LocationKind, LocationKind | null> = { state: null, hub: null, institution: 'state', campus: 'institution', zone: 'campus' };

export const locationsService = {
  listActive: () => repo.listActive(),
  listAll: () => repo.listAll(),

  async create(actor: { id: string; email: string }, input: { kind: LocationKind; parentId: string | null; name: string }): Promise<AdminLocation> {
    const wanted = PARENT_OF[input.kind];
    if (wanted) {
      const parent = input.parentId ? await repo.get(input.parentId) : null;
      if (!parent) throw notFound('Parent location not found');
      if (parent.kind !== wanted) throw badRequest(`A ${input.kind} must sit under a ${wanted}`);
    }
    try {
      const created = await repo.create(input);
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'location.create', entityType: 'location', entityId: created.id, details: { kind: created.kind, name: created.name } });
      return created;
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict(`There is already a ${input.kind} called "${input.name}" there`);
      throw err;
    }
  },

  async update(actor: { id: string; email: string }, id: string, patch: { name?: string | undefined; isActive?: boolean | undefined; sortOrder?: number | undefined }): Promise<AdminLocation> {
    try {
      const updated = await repo.update(id, patch);
      if (!updated) throw notFound('Location not found');
      await auditRepository.record({ actorId: actor.id, actorEmail: actor.email, action: 'location.update', entityType: 'location', entityId: id, details: { ...patch } });
      return updated;
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('That name is already used there');
      throw err;
    }
  },
};
