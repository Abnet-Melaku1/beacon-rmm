import { argon2Sync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hashPassword, verifyAgainstDummy, verifyPassword } from './password.js';

describe('password hashing', () => {
  it('writes an argon2id PHC string with the configured parameters', async () => {
    const hash = await hashPassword('correct horse battery staple');

    expect(hash).toMatch(
      /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/,
    );
  });

  it('accepts the right password and rejects a wrong one', async () => {
    const hash = await hashPassword('correct horse battery staple');

    await expect(verifyPassword('correct horse battery staple', hash)).resolves.toBe(true);
    await expect(verifyPassword('correct horse battery stapler', hash)).resolves.toBe(false);
  });

  it('salts every hash, so the same password hashes differently', async () => {
    const [first, second] = await Promise.all([hashPassword('same'), hashPassword('same')]);

    expect(first).not.toBe(second);
  });

  it('verifies a hash made with other parameters, using the ones stored in it', async () => {
    // Built by hand with weaker settings than ours, like a hash written before a parameter bump.
    const salt = Buffer.from('somesaltsomesalt');
    const tag = argon2Sync('argon2id', {
      message: 'password',
      nonce: salt,
      memory: 4096,
      passes: 3,
      parallelism: 1,
      tagLength: 32,
    });
    const b64 = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '');
    const reference = `$argon2id$v=19$m=4096,t=3,p=1$${b64(salt)}$${b64(tag)}`;

    await expect(verifyPassword('password', reference)).resolves.toBe(true);
  });

  it.each([
    ['not a PHC string', 'hunter2'],
    ['another algorithm', '$argon2i$v=19$m=4096,t=3,p=1$c2FsdHNhbHQ$aGFzaGhhc2g'],
    ['a memory cost past the cap', '$argon2id$v=19$m=9999999,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2g'],
  ])('throws on a stored hash that is %s', async (_case, stored) => {
    await expect(verifyPassword('password', stored)).rejects.toThrow(/Stored password hash/);
  });

  it('always fails the dummy check', async () => {
    await expect(verifyAgainstDummy('anything')).resolves.toBe(false);
  });
});
