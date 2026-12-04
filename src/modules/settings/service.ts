import { formatKobo } from '../../lib/money.js';
import { unprocessable } from '../../lib/errors.js';
import { secretsRepository } from '../payments/secrets.repository.js';
import { fieldOfKey, MIN_UPLOAD_FEE_KOBO, PUBLIC_FIELDS, SETTING_DEFAULTS, SETTING_FIELDS, settingsShape } from './registry.js';
import type { PlatformSettings, PublicSettings } from './registry.js';
import { settingsRepository as repo } from './repository.js';
import type { SettingRow } from './repository.js';

/**
 * Stored rows laid over the defaults. A missing row, or a value that no longer passes the current rules, falls back to
 * the default instead of breaking checkout or publishing. Always read fresh: a toggle applies to the very next request.
 */
export function mergeSettings(rows: SettingRow[]): PlatformSettings {
  const out: PlatformSettings = { ...SETTING_DEFAULTS };
  for (const row of rows) {
    const field = fieldOfKey(row.key);
    if (!field) continue;
    const parsed = settingsShape[field].safeParse(row.value);
    if (parsed.success) (out as Record<string, unknown>)[field] = parsed.data;
  }
  return out;
}

const same = (a: unknown, b: unknown) => a === b;

export const settingsService = {
  async getAll(): Promise<PlatformSettings> {
    return mergeSettings(await repo.getAll());
  },

  async getPublic(): Promise<PublicSettings> {
    const all = await this.getAll();
    return Object.fromEntries(PUBLIC_FIELDS.map((f) => [f, all[f]])) as PublicSettings;
  },

  /** Applies a partial change. Rules that span several settings are checked on the merged result. */
  async update(patch: Partial<PlatformSettings>, actor: { id: string; email: string }): Promise<PlatformSettings> {
    const current = await this.getAll();
    const changed: Partial<PlatformSettings> = {};
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const f of SETTING_FIELDS) {
      const to = patch[f];
      if (to !== undefined && !same(to, current[f])) {
        (changed as Record<string, unknown>)[f] = to;
        changes[f] = { from: current[f], to };
      }
    }
    if (!Object.keys(changed).length) return current;

    const next = { ...current, ...changed };
    if (next.uploadPaymentEnabled) {
      if (next.uploadPaymentAmountKobo < MIN_UPLOAD_FEE_KOBO) {
        throw unprocessable('SETTINGS_INVALID', `Set a publishing fee of at least ${formatKobo(MIN_UPLOAD_FEE_KOBO)} before turning it on.`);
      }
      // Turning the fee on (or changing it) while no secret key is saved would leave sellers unable to publish.
      if (('uploadPaymentEnabled' in changed || 'uploadPaymentAmountKobo' in changed) && !(await secretsRepository.has('paystack_secret_key'))) {
        throw unprocessable('PAYSTACK_NOT_CONFIGURED', 'Add and verify your Paystack keys before charging a publishing fee.');
      }
    }

    await repo.update(changed, changes, actor);
    return next;
  },
};
