import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Stateless encrypted tokens: every OAuth artefact (client id, code, access and
 * refresh token) is an AES-256-GCM sealed JSON payload. The purpose is bound as
 * additional data, so a code can never be replayed as an access token.
 */
export type SealPurpose = 'client' | 'code' | 'access' | 'refresh' | 'upload';

type Sealed<T> = T & { exp?: number };

export const createSealer = (secret: string) => {
  if (secret.length < 32) {
    throw new Error('MCP_SECRET must be at least 32 characters');
  }

  const key = Buffer.from(hkdfSync('sha256', secret, 'documenso-mcp', 'seal-v1', 32));

  const seal = <T extends object>(purpose: SealPurpose, payload: T, ttlSeconds?: number) => {
    const body: Sealed<T> = ttlSeconds
      ? { ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds }
      : { ...payload };

    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(purpose));

    const encrypted = Buffer.concat([cipher.update(JSON.stringify(body), 'utf8'), cipher.final()]);

    return Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString('base64url');
  };

  const unseal = <T extends object>(purpose: SealPurpose, token: string): Sealed<T> | null => {
    try {
      const raw = Buffer.from(token, 'base64url');

      if (raw.length < 12 + 16 + 1) {
        return null;
      }

      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAAD(Buffer.from(purpose));
      decipher.setAuthTag(raw.subarray(raw.length - 16));

      const decrypted = Buffer.concat([
        decipher.update(raw.subarray(12, raw.length - 16)),
        decipher.final(),
      ]);

      const body = JSON.parse(decrypted.toString('utf8')) as Sealed<T>;

      if (body.exp !== undefined && body.exp < Math.floor(Date.now() / 1000)) {
        return null;
      }

      return body;
    } catch {
      return null;
    }
  };

  return { seal, unseal };
};

export type Sealer = ReturnType<typeof createSealer>;
