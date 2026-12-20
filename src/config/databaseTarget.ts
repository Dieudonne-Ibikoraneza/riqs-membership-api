function databaseName(connectionString: string | undefined, variable: string): string {
  // Configuration errors must never include a connection URL or its credentials.
  try {
    if (!connectionString) throw new Error();
    const url = new URL(connectionString);
    const name = decodeURI(url.pathname.slice(1));
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !name || !name.trim()) throw new Error();
    return name;
  } catch {
    throw new Error(`${variable} must be a PostgreSQL URL with an explicit database name.`);
  }
}

export function configuredDatabaseName(env: NodeJS.ProcessEnv): string {
  const name = databaseName(env.DATABASE_URL, 'DATABASE_URL');
  if (env.DIRECT_URL && databaseName(env.DIRECT_URL, 'DIRECT_URL') !== name) {
    throw new Error('DATABASE_URL and DIRECT_URL must select the same database name. Check runtime and migration settings.');
  }
  if (env.EXPECTED_DATABASE_NAME && env.EXPECTED_DATABASE_NAME !== name) {
    throw new Error('DATABASE_URL does not select EXPECTED_DATABASE_NAME. Database names are case-sensitive.');
  }
  return name;
}

export function assertConnectedDatabase(actualName: string, expectedName: string): void {
  if (actualName !== expectedName) {
    throw new Error('The connected database does not match the configured database name.');
  }
}
