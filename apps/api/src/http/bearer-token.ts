export function parseBearerToken(authorization = ''): string | undefined {
  return /^Bearer ([\w.-]+)$/i.exec(authorization)?.[1];
}
