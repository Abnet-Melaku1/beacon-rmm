// Prints a new COMMAND_SIGNING_KEY line for apps/api/.env. Keep it secret: whoever holds it can
// sign commands that every agent of this server will run. Rotating it means agents must trust
// the new public key, so don't regenerate it casually.
import { generateKeyPairSync } from 'node:crypto';

const { privateKey } = generateKeyPairSync('ed25519');
const der = privateKey.export({ format: 'der', type: 'pkcs8' });
process.stdout.write(`COMMAND_SIGNING_KEY=${der.toString('base64')}\n`);
