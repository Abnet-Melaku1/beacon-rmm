import { GenericContainer, type StartedTestContainer } from 'testcontainers';

export interface TestRedis {
  url: string;
  container: StartedTestContainer;
}

export async function startRedis(): Promise<TestRedis> {
  const container = await new GenericContainer('redis:8.12.2-alpine')
    .withExposedPorts(6379)
    .start();
  return {
    url: `redis://${container.getHost()}:${String(container.getMappedPort(6379))}`,
    container,
  };
}
