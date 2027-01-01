import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Env } from '../config/env.js';
import {
  COMMAND_SIGNATURE_CONTEXT,
  CommandSigner,
  MissingSigningKeyError,
} from './command-signer.js';

const keyPair = () => generateKeyPairSync('ed25519');
const envWith = (key: string | undefined) => ({ COMMAND_SIGNING_KEY: key }) as Env;
const base64Key = ({ privateKey }: ReturnType<typeof keyPair>) =>
  privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');

const COMMAND = {
  commandId: '01a2a1aa-0000-7000-8000-000000000001',
  tenantId: '01a2a1aa-0000-7000-8000-000000000002',
  deviceId: '01a2a1aa-0000-7000-8000-000000000003',
  shell: 'bash',
  script: 'uptime',
  timeoutSeconds: 60,
  issuedAt: '2026-06-01T12:00:00.000Z',
  expiresAt: '2026-06-01T12:10:00.000Z',
} as const;

/** Verifies as the agent will: with only the published raw public key. */
function verifyWithPublished(signer: CommandSigner, payload: string, signature: string) {
  const raw = Buffer.from(signer.publicKey.publicKey, 'base64');
  // SPKI header for Ed25519 (RFC 8410), followed by the raw key.
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  const publicKey = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  return verify(
    null,
    Buffer.from(COMMAND_SIGNATURE_CONTEXT + payload),
    publicKey,
    Buffer.from(signature, 'base64'),
  );
}

describe('CommandSigner', () => {
  it('signs the payload bytes so the published public key verifies them', () => {
    const signer = new CommandSigner(envWith(base64Key(keyPair())));
    const { payload, signature, keyId } = signer.sign(COMMAND);

    expect(JSON.parse(payload)).toEqual({
      version: 1,
      ...COMMAND,
      nonce: expect.any(String) as string,
    });
    expect(keyId).toBe(signer.publicKey.keyId);
    expect(Buffer.from(signer.publicKey.publicKey, 'base64')).toHaveLength(32);
    expect(verifyWithPublished(signer, payload, signature)).toBe(true);
  });

  it('produces a signature that fails for any changed byte, or without the context', () => {
    const signer = new CommandSigner(envWith(base64Key(keyPair())));
    const { payload, signature } = signer.sign(COMMAND);

    expect(verifyWithPublished(signer, payload.replace('uptime', 'rm -rf'), signature)).toBe(false);
    const raw = Buffer.from(signer.publicKey.publicKey, 'base64');
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
    const publicKey = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    expect(verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, 'base64'))).toBe(
      false,
    );
  });

  it('uses a new nonce for every signature', () => {
    const signer = new CommandSigner(envWith(base64Key(keyPair())));
    const nonce = () => (JSON.parse(signer.sign(COMMAND).payload) as { nonce: string }).nonce;

    expect(nonce()).not.toBe(nonce());
  });

  it('names different keys differently', () => {
    const a = new CommandSigner(envWith(base64Key(keyPair())));
    const b = new CommandSigner(envWith(base64Key(keyPair())));

    expect(a.publicKey.keyId).not.toBe(b.publicKey.keyId);
  });

  it('refuses to start without a key', () => {
    expect(() => new CommandSigner(envWith(undefined))).toThrow(MissingSigningKeyError);
  });
});
