import { type DynamicModule, Module } from '@nestjs/common';
import { DevicesModule } from '../devices/devices.module.js';
import {
  AGENT_CHANNEL_OPTIONS,
  type AgentChannelOptions,
  defaultAgentChannelOptions,
} from './agent-channel.options.js';
import { AgentChannelGateway } from './agent-channel.gateway.js';
import { AgentConnections } from './agent-connections.js';

/** Runs in the API process. Needs the WsAdapter (see app.ts). */
@Module({})
export class AgentChannelModule {
  static forRoot(overrides: Partial<AgentChannelOptions> = {}): DynamicModule {
    return {
      module: AgentChannelModule,
      imports: [DevicesModule],
      providers: [
        {
          provide: AGENT_CHANNEL_OPTIONS,
          useValue: { ...defaultAgentChannelOptions(), ...overrides },
        },
        AgentConnections,
        AgentChannelGateway,
      ],
      exports: [AgentConnections],
    };
  }
}
