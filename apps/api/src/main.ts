import 'reflect-metadata';
import { createApp } from './app.js';
import { type Env, InvalidEnvError, loadEnv } from './config/env.js';

function loadEnvOrExit(): Env {
  try {
    return loadEnv(process.env);
  } catch (error) {
    if (!(error instanceof InvalidEnvError)) throw error;
    // The logger needs a valid config, so this one message goes straight to stderr.
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

const env = loadEnvOrExit();
const app = await createApp(env);
await app.listen(env.PORT, env.HOST);
