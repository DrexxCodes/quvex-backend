import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, maskSecret } from '../src/lib/crypto.js';
import { formatKobo } from '../src/lib/money.js';
import { modeOfKey, PUBLIC_KEY_RE, SECRET_KEY_RE } from '../src/providers/paystack/keys.js';
import { approvedStatus, needsUploadPayment, publishTarget } from '../src/modules/products/publish-rules.js';
import { fieldOfKey, SETTING_DEFAULTS, SETTING_FIELDS, settingKey, settingsSchema } from '../src/modules/settings/registry.js';
import { updateSettingsBody } from '../src/modules/settings/schema.js';
import { mergeSettings } from '../src/modules/settings/service.js';

const PASS = 'a-very-long-passphrase-for-tests-1234567890';

describe('crypto', () => {
  it('round trips and never stores the plain text', () => {
    const stored = encryptSecret('sk_test_abcdefghijklmnop', 'paystack_secret_key', PASS);
    expect(stored.startsWith('v1.')).toBe(true);
    expect(stored).not.toContain('sk_test');
    expect(decryptSecret(stored, 'paystack_secret_key', PASS)).toBe('sk_test_abcdefghijklmnop');
  });
  it('uses a fresh iv every time', () => {
    expect(encryptSecret('same', 'n', PASS)).not.toBe(encryptSecret('same', 'n', PASS));
  });
  it('fails with the wrong key, a different row name, or tampering', () => {
    const stored = encryptSecret('secret-value', 'paystack_secret_key', PASS);
    expect(() => decryptSecret(stored, 'paystack_secret_key', `${PASS}x`)).toThrow();
    expect(() => decryptSecret(stored, 'paystack_public_key', PASS)).toThrow(); // ciphertext copied onto another row
    const [v, iv, tag, ct] = stored.split('.');
    expect(() => decryptSecret([v, iv, tag, `${ct!.slice(0, -2)}AA`].join('.'), 'paystack_secret_key', PASS)).toThrow();
    expect(() => decryptSecret('nonsense', 'x', PASS)).toThrow(/format/);
  });
  it('masks to a prefix and the last 4 characters only', () => {
    expect(maskSecret('sk_live_abcdefghijklmnop1234')).toBe('sk_live_••••••••1234');
    expect(maskSecret('whsec-supersecretvalue')).toBe('••••••••alue');
    expect(maskSecret('sk_live_abcdefghijklmnop1234')).not.toContain('abcdefgh');
  });
});

describe('formatKobo', () => {
  it.each([[0, '₦0'], [50_000, '₦500'], [125_050, '₦1,250.50'], [100_000_000, '₦1,000,000'], [5, '₦0.05']])('%i is %s', (k, text) => expect(formatKobo(k)).toBe(text));
  it('refuses floats and negatives', () => {
    expect(() => formatKobo(1.5)).toThrow();
    expect(() => formatKobo(-1)).toThrow();
  });
});

describe('paystack key formats', () => {
  it('accepts real looking keys and tells test from live', () => {
    expect(SECRET_KEY_RE.test('sk_test_' + 'a'.repeat(40))).toBe(true);
    expect(modeOfKey('sk_live_' + 'a'.repeat(40))).toBe('live');
    expect(modeOfKey('pk_test_' + 'a'.repeat(40))).toBe('test');
    expect(modeOfKey('sk_live_••••••••1234')).toBe('live'); // masked hints work too
  });
  it('rejects typos, the wrong kind of key and junk', () => {
    for (const bad of ['', 'sk_test_short', 'pk_test_' + 'a'.repeat(40), 'sk_prod_' + 'a'.repeat(40), ' sk_test_' + 'a'.repeat(40), 'sk_test_' + 'a'.repeat(40) + ' x']) expect(SECRET_KEY_RE.test(bad)).toBe(false);
    expect(PUBLIC_KEY_RE.test('sk_test_' + 'a'.repeat(40))).toBe(false);
    expect(modeOfKey('hello')).toBeNull();
    expect(modeOfKey(null)).toBeNull();
  });
});

describe('settings registry', () => {
  it('has a default that passes its own rules, for every setting', () => {
    expect(settingsSchema.safeParse(SETTING_DEFAULTS).success).toBe(true);
    expect(Object.keys(SETTING_DEFAULTS).sort()).toEqual([...SETTING_FIELDS].sort());
  });
  it('maps names to storage keys both ways', () => {
    expect(settingKey('uploadPaymentAmountKobo')).toBe('upload_payment_amount_kobo');
    expect(settingKey('feePercentBps')).toBe('fee_percent_bps');
    for (const f of SETTING_FIELDS) expect(fieldOfKey(settingKey(f))).toBe(f);
    expect(fieldOfKey('nope')).toBeUndefined();
  });
  it('rejects out of range, fractional and unknown values in a patch', () => {
    for (const bad of [{ holdPeriodDays: -1 }, { holdPeriodDays: 91 }, { feePercentBps: 5001 }, { feePercentBps: 1.5 }, { uploadPaymentAmountKobo: 0.5 }, { payoutFeePayer: 'buyer' }, { approvalRequiredProducts: 'yes' }, { pinLockoutMinutes: 0 }, { minWithdrawalKobo: 10 }, { nonsense: 1 }, {}]) {
      expect(updateSettingsBody.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(updateSettingsBody.safeParse({ holdPeriodDays: 0, payoutApproval: 'automatic' }).success).toBe(true);
  });
  it('mergeSettings lays rows over defaults and skips unknown or invalid rows', () => {
    const m = mergeSettings([
      { key: 'hold_period_days', value: 10 },
      { key: 'payout_fee_payer', value: 'platform' },
      { key: 'fee_percent_bps', value: 99999 }, // fails today's rules, default kept
      { key: 'who_knows', value: 1 },
    ]);
    expect(m.holdPeriodDays).toBe(10);
    expect(m.payoutFeePayer).toBe('platform');
    expect(m.feePercentBps).toBe(SETTING_DEFAULTS.feePercentBps);
    expect(mergeSettings([])).toEqual(SETTING_DEFAULTS);
  });
});

describe('publish rules', () => {
  const p = (status: Parameters<typeof needsUploadPayment>[1]['status'], uploadPaid = false) => ({ status, uploadPaid });
  it('charges only a new, unpaid publish while the toggle is on', () => {
    expect(needsUploadPayment(true, p('draft'))).toBe(true);
    expect(needsUploadPayment(true, p('rejected'))).toBe(true);
    expect(needsUploadPayment(false, p('draft'))).toBe(false);
    expect(needsUploadPayment(true, p('draft', true))).toBe(false);
    for (const s of ['paused', 'active', 'sold_out', 'pending_review', 'archived'] as const) expect(needsUploadPayment(true, p(s))).toBe(false);
  });
  it('lands in review only from draft or rejected, otherwise live or sold out by stock', () => {
    const base = { trackQuantity: false, stockQuantity: null };
    expect(publishTarget({ status: 'draft', ...base }, true)).toBe('pending_review');
    expect(publishTarget({ status: 'rejected', ...base }, true)).toBe('pending_review');
    expect(publishTarget({ status: 'paused', ...base }, true)).toBe('active');
    expect(publishTarget({ status: 'draft', ...base }, false)).toBe('active');
    expect(publishTarget({ status: 'draft', trackQuantity: true, stockQuantity: 0 }, false)).toBe('sold_out');
    expect(publishTarget({ status: 'paused', trackQuantity: true, stockQuantity: 0 }, true)).toBe('sold_out');
    expect(approvedStatus({ trackQuantity: true, stockQuantity: 0 })).toBe('sold_out');
    expect(approvedStatus({ trackQuantity: true, stockQuantity: 3 })).toBe('active');
    expect(approvedStatus({ trackQuantity: false, stockQuantity: 0 })).toBe('active');
  });
});
