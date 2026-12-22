import 'reflect-metadata';
import { loadEnvOrExit } from './config/load-env-or-exit.js';
import { createWorker } from './worker-app.js';

await createWorker(loadEnvOrExit());
