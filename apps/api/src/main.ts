import 'reflect-metadata';
import { createApp } from './app.js';
import { loadEnvOrExit } from './config/load-env-or-exit.js';

const env = loadEnvOrExit();
const app = await createApp(env);
await app.listen(env.PORT, env.HOST);
