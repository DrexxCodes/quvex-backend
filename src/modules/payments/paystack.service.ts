import { config } from '../../config/index.js';
import { AppError, unprocessable } from '../../lib/errors.js';
import { decryptSecret, encryptSecret, maskSecret, secretsUnavailable } from '../../lib/crypto.js';
import { paystack } from '../../providers/paystack/index.js';
import type { PaystackClient } from '../../providers/paystack/index.js';
import { modeOfKey, PUBLIC_KEY_RE, SECRET_KEY_RE } from '../../providers/paystack/keys.js';
import { secretsRepository } from './secrets.repository.js';
import type { SecretName, KeyTestReport, PaystackStatus, SecretStatus } from './types.js';

type Actor = { id: string; email: string };

/** Tests swap this to avoid real network calls. */
export const paystackFactory = { create: (secretKey: string): PaystackClient => paystack({ secretKey }) };

const encryptionKey = () => {
  const key = config.SECRET_ENCRYPTION_KEY;
  if (!key) throw secretsUnavailable();
  return key;
};

const report = (r: Omit<KeyTestReport, 'checkedAt'>): KeyTestReport => ({ ...r, checkedAt: new Date().toISOString() });

async function readSecret(name: SecretName): Promise<string | null> {
  const stored = await secretsRepository.getCiphertext(name);
  return stored ? decryptSecret(stored, name, encryptionKey()) : null;
}

export const paystackConfigService = {
  /** Masked view for the admin screen. Never decrypts anything. */
  async status(): Promise<PaystackStatus> {
    const meta = new Map((await secretsRepository.meta()).map((m) => [m.name, m]));
    const one = (name: SecretName): SecretStatus => {
      const m = meta.get(name);
      return { set: Boolean(m), hint: m?.hint ?? null, updatedAt: m ? m.updatedAt.toISOString() : null };
    };
    const secretKey = one('paystack_secret_key');
    return { configured: secretKey.set, mode: modeOfKey(secretKey.hint), publicKey: one('paystack_public_key'), secretKey, webhookSecret: one('paystack_webhook_secret') };
  },

  /** For payment calls. Null when no secret key has been saved. */
  getSecretKey: (): Promise<string | null> => readSecret('paystack_secret_key'),

  /**
   * The key that signs webhooks (x-paystack-signature): the separate webhook secret when the admin saved one,
   * otherwise the secret key, which is what Paystack signs with. Null when neither is saved.
   */
  async getWebhookSigningKey(): Promise<string | null> {
    return (await readSecret('paystack_webhook_secret')) ?? (await readSecret('paystack_secret_key'));
  },

  /**
   * Calls Paystack with the key being tested (typed into the form, or the saved one when none is given) and says whether
   * it works and whether it is a test or live key. A public key of the other mode is flagged. Never throws for a bad key.
   */
  async test(input: { secretKey?: string | undefined; publicKey?: string | undefined }): Promise<KeyTestReport> {
    const secret = input.secretKey ?? (await readSecret('paystack_secret_key'));
    if (!secret) return report({ result: 'not_configured', mode: null, message: 'No secret key to test. Enter one, or save your keys first.', publicKeyMatches: null });
    if (!SECRET_KEY_RE.test(secret)) {
      return report({ result: 'invalid', mode: null, message: 'That does not look like a Paystack secret key. It starts with sk_test_ or sk_live_.', publicKeyMatches: null });
    }
    const mode = modeOfKey(secret);

    const publicKey = input.publicKey ?? (input.secretKey ? null : await readSecret('paystack_public_key'));
    if (input.publicKey !== undefined && !PUBLIC_KEY_RE.test(input.publicKey)) {
      return report({ result: 'invalid', mode, message: 'That does not look like a Paystack public key. It starts with pk_test_ or pk_live_.', publicKeyMatches: null });
    }
    const publicKeyMatches = publicKey ? modeOfKey(publicKey) === mode : null;

    const check = await paystackFactory.create(secret).checkKey();
    if (check.result !== 'valid') return report({ result: check.result, mode, message: check.message, publicKeyMatches });
    if (publicKeyMatches === false) {
      return report({ result: 'invalid', mode, message: `The secret key is a ${mode} key but the public key is a ${mode === 'live' ? 'test' : 'live'} key. Use a matching pair.`, publicKeyMatches });
    }
    return report({ result: 'valid', mode, message: `Connected to Paystack in ${mode} mode.`, publicKeyMatches });
  },

  /**
   * Saves any of the three keys, encrypted. A secret key is verified with Paystack first: a key Paystack rejects is never
   * stored (422). If Paystack cannot be reached nothing is stored either (503), so what is saved is always known good.
   * Public and secret keys must be the same mode, counting the one already saved.
   */
  async save(input: { publicKey?: string | undefined; secretKey?: string | undefined; webhookSecret?: string | undefined }, actor: Actor): Promise<PaystackStatus> {
    const key = encryptionKey();
    const current = await this.status();

    const secretMode = input.secretKey ? modeOfKey(input.secretKey) : current.mode;
    const publicMode = input.publicKey ? modeOfKey(input.publicKey) : modeOfKey(current.publicKey.hint);
    if (secretMode && publicMode && secretMode !== publicMode) {
      throw unprocessable('PAYSTACK_MODE_MISMATCH', `The secret key is a ${secretMode} key but the public key is a ${publicMode} key. Save a matching pair together.`);
    }

    if (input.secretKey) {
      const check = await paystackFactory.create(input.secretKey).checkKey();
      if (check.result === 'invalid') throw unprocessable('PAYSTACK_KEY_INVALID', `Paystack rejected this secret key. ${check.message}`);
      if (check.result === 'unreachable') throw new AppError(503, 'PAYSTACK_UNREACHABLE', `Could not verify the key with Paystack, so nothing was saved. ${check.message}. Try again.`);
    }

    const entries = (
      [
        ['paystack_public_key', input.publicKey],
        ['paystack_secret_key', input.secretKey],
        ['paystack_webhook_secret', input.webhookSecret],
      ] as Array<[SecretName, string | undefined]>
    )
      .filter((e): e is [SecretName, string] => e[1] !== undefined)
      .map(([name, value]) => ({ name, ciphertext: encryptSecret(value, name, key), hint: maskSecret(value) }));

    await secretsRepository.upsertMany(entries, actor, { updated: entries.map((e) => e.name), mode: secretMode });
    return this.status();
  },
};
