import { Module } from '@nestjs/common';
import { CommandSigner } from './command-signer.js';

/**
 * The signing key, for the API process only: commands sign with it, enrollment hands out its
 * public half, delivery sends what it signed. The worker never imports this, so never holds it.
 */
@Module({
  providers: [CommandSigner],
  exports: [CommandSigner],
})
export class CommandSigningModule {}
