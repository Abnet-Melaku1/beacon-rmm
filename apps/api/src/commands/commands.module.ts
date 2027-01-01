import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { CommandSigner } from './command-signer.js';
import { CommandsController } from './commands.controller.js';
import { CommandsRepository } from './commands.repository.js';

@Module({
  imports: [AuthModule, DatabaseModule],
  controllers: [CommandsController],
  providers: [CommandSigner, CommandsRepository],
  exports: [CommandSigner],
})
export class CommandsModule {}
