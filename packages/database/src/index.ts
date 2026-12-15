export interface DatabaseHealth {
  readonly connected: boolean;
}

interface D1DatabaseLike {
  prepare(query: string): {
    first<T = unknown>(): Promise<T | null>;
  };
}

export async function checkDatabaseHealth(
  database: D1DatabaseLike,
): Promise<DatabaseHealth> {
  await database.prepare("SELECT 1").first();
  return { connected: true };
}
