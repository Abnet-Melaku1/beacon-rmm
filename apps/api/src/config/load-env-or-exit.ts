import { type Env, InvalidEnvError, loadEnv } from './env.js';

export function loadEnvOrExit(): Env {
  try {
    return loadEnv(process.env);
  } catch (error) {
    if (!(error instanceof InvalidEnvError)) throw error;
    // The logger needs a valid config, so this one message goes straight to stderr.
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
