// AES-256-GCM with a key derived from the password (PBKDF2-SHA-256).
// The key is non-extractable and lives only in memory while the vault is open.

const PBKDF2_ITERATIONS = 600000;

export function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

export async function deriveKey(password, salt) {
  const base = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encrypt(key, data) {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
  return { iv, ct };
}

export function decrypt(key, { iv, ct }) {
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
}
