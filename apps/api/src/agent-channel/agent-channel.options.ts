export interface AgentChannelOptions {
  /**
   * Pings find agents that vanished without closing (power cut, dropped network), so they don't
   * look connected, and keep proxies from closing quiet connections.
   */
  pingIntervalMs: number;
}

export const AGENT_CHANNEL_OPTIONS = Symbol('AGENT_CHANNEL_OPTIONS');

export const defaultAgentChannelOptions = (): AgentChannelOptions => ({
  pingIntervalMs: 30_000,
});
