import { type DynamicModule, Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { DevicesModule } from '../devices/devices.module.js';
import { AgentChannelBusModule } from './agent-channel-bus.module.js';
import {
  AGENT_CHANNEL_OPTIONS,
  type AgentChannelOptions,
  defaultAgentChannelOptions,
} from './agent-channel.options.js';
import { AgentChannelGateway } from './agent-channel.gateway.js';
import { AgentConnections } from './agent-connections.js';
import { CommandDelivery } from './command-delivery.js';
import { CommandDeliveryRepository } from './command-delivery.repository.js';

/** Runs in the API process. Needs the WsAdapter (see app.ts). */
@Module({})
export class AgentChannelModule {
  static forRoot(overrides: Partial<AgentChannelOptions> = {}): DynamicModule {
    return {
      module: AgentChannelModule,
      imports: [AgentChannelBusModule, DatabaseModule, DevicesModule],
      providers: [
        {
          provide: AGENT_CHANNEL_OPTIONS,
          useValue: { ...defaultAgentChannelOptions(), ...overrides },
        },
        AgentConnections,
        AgentChannelGateway,
        CommandDelivery,
        CommandDeliveryRepository,
      ],
      exports: [AgentConnections],
    };
  }
}
