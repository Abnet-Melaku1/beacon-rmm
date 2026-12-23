import { argon2, randomBytes, timingSafeEqual, type Argon2Parameters } from 'node:crypto';
import { promisify } from 'node:util';

const argon2Async = promisify(argon2);

/**
 * OWASP's minimum for argon2id: 19 MiB of memory, 2 passes, 1 lane (about 35 ms here). Each hash
 * stores the parameters it was made with, so raising these later does not break old passwords.
 */
export const PASSWORD_HASH_PARAMS = { memory: 19_456, passes: 2, parallelism: 1 } as const;

const SALT_BYTES = 16;
const TAG_BYTES = 32;

// PHC string format, the same one the argon2 CLI and most libraries write.
const PHC_PATTERN =
  /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

// A stored hash is trusted data, but a corrupted row must not be able to ask for gigabytes.
const MAX_MEMORY_KIB = 262_144;
const MAX_PASSES = 10;

interface ParsedHash {
  readonly params: Pick<Argon2Parameters, 'memory' | 'passes' | 'parallelism'>;
  readonly salt: Buffer;
  readonly tag: Buffer;
}

const unpadded = (bytes: Buffer): string => bytes.toString('base64').replace(/=+$/, '');

const derive = async (
  password: string,
  salt: Buffer,
  params: ParsedHash['params'],
  tagLength: number,
): Promise<Buffer> =>
  argon2Async('argon2id', { message: password, nonce: salt, tagLength, ...params });

export const hashPassword = async (password: string): Promise<string> => {
  const salt = randomBytes(SALT_BYTES);
  const tag = await derive(password, salt, PASSWORD_HASH_PARAMS, TAG_BYTES);
  const { memory, passes, parallelism } = PASSWORD_HASH_PARAMS;
  return `$argon2id$v=19$m=${String(memory)},t=${String(passes)},p=${String(parallelism)}$${unpadded(salt)}$${unpadded(tag)}`;
};

const parseHash = (phc: string): ParsedHash => {
  const match = PHC_PATTERN.exec(phc);
  const [, memory, passes, parallelism, salt, tag] = match ?? [];
  if (
    memory === undefined ||
    passes === undefined ||
    parallelism === undefined ||
    salt === undefined ||
    tag === undefined
  ) {
    throw new Error('Stored password hash is not an argon2id PHC string');
  }
  const params = {
    memory: Number(memory),
    passes: Number(passes),
    parallelism: Number(parallelism),
  };
  if (params.memory > MAX_MEMORY_KIB || params.passes > MAX_PASSES) {
    throw new Error('Stored password hash asks for more work than allowed');
  }
  return { params, salt: Buffer.from(salt, 'base64'), tag: Buffer.from(tag, 'base64') };
};

export const verifyPassword = async (password: string, phc: string): Promise<boolean> => {
  const { params, salt, tag } = parseHash(phc);
  const candidate = await derive(password, salt, params, tag.length);
  // Constant time, so the response time says nothing about how many bytes matched.
  return timingSafeEqual(candidate, tag);
};

let dummyHash: Promise<string> | undefined;

/**
 * Does the same work as checking a real password, then fails. Login calls it for an unknown email
 * so that "no such user" takes as long as "wrong password" and timing does not reveal accounts.
 */
export const verifyAgainstDummy = async (password: string): Promise<false> => {
  dummyHash ??= hashPassword(randomBytes(32).toString('hex'));
  await verifyPassword(password, await dummyHash);
  return false;
};
