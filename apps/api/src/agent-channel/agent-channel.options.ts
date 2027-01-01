export interface AgentChannelOptions {
  /**
   * Pings find agents that vanished without closing (power cut, dropped network), so they don't
   * look connected, and keep proxies from closing quiet connections.
   */
  pingIntervalMs: number;
  /**
   * How often to look for commands the bus hint missed (Redis down when it was published). The
   * worst-case delivery delay then, well inside a command's 10-minute lifetime.
   */
  commandSweepIntervalMs: number;
}

export const AGENT_CHANNEL_OPTIONS = Symbol('AGENT_CHANNEL_OPTIONS');

export const defaultAgentChannelOptions = (): AgentChannelOptions => ({
  pingIntervalMs: 30_000,
  commandSweepIntervalMs: 15_000,
});
