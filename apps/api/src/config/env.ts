import { createPrivateKey } from 'node:crypto';
import { z } from 'zod';

/** True for a base64 PKCS#8 DER Ed25519 private key, the format `generate-signing-key` prints. */
function isEd25519PrivateKey(value: string): boolean {
  try {
    const key = createPrivateKey({
      key: Buffer.from(value, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    return key.asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  // HS256 key for access tokens. 32+ characters; generate with: openssl rand -base64 48
  JWT_SECRET: z.string().min(32),
  // Signs remote commands; agents verify with the public key they got at enrollment. Generate
  // with: pnpm --filter api generate-signing-key. Optional here so the worker, which never signs,
  // doesn't hold it; the API refuses to start without it (CommandSigner).
  COMMAND_SIGNING_KEY: z
    .string()
    .refine(isEd25519PrivateKey, 'must be a base64 PKCS#8 Ed25519 private key')
    .optional(),
});

export type Env = Readonly<z.infer<typeof envSchema>>;

export class InvalidEnvError extends Error {
  override readonly name = 'InvalidEnvError';
}

/** Lists every invalid variable at once, by name only: values may contain passwords. */
export function loadEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (result.success) return result.data;

  const problems = result.error.issues.map(
    (issue) => `  - ${issue.path.join('.')}: ${issue.message}`,
  );
  throw new InvalidEnvError(`Invalid environment variables:\n${problems.join('\n')}`);
}
