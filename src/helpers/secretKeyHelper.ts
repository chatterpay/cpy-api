import crypto from 'crypto';

/** Shortest secret accepted as key material for data protected at rest. */
export const MIN_SECRET_KEY_LENGTH = 32;

/**
 * Returns the secret, or throws when it is missing or shorter than `MIN_SECRET_KEY_LENGTH`.
 * There is no fallback value: a known key would leave the protected data readable from a database
 * dump.
 *
 * @param {string} name - Environment variable name, used only in the error message.
 * @param {string | undefined} value - The secret as read from the environment.
 * @returns {string} The secret.
 */
export function requireSecretKey(name: string, value: string | undefined): string {
  if (!value || value.length < MIN_SECRET_KEY_LENGTH) {
    throw new Error(`${name} is not configured (at least ${MIN_SECRET_KEY_LENGTH} characters)`);
  }
  return value;
}

/**
 * 32-byte key derived from a secret for one kind of data: HMAC-SHA256 of the label keyed with the
 * secret. Each use passes its own label, so two keys derived from the same secret are independent.
 *
 * @param {string} name - Environment variable name, used only in the error message.
 * @param {string | undefined} value - The secret as read from the environment.
 * @param {string} label - Fixed name of the kind of data the key protects.
 * @returns {Buffer} The derived key.
 */
export function deriveLabeledKey(name: string, value: string | undefined, label: string): Buffer {
  return crypto.createHmac('sha256', requireSecretKey(name, value)).update(label).digest();
}
