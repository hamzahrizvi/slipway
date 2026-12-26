import type { Sql } from 'postgres';

/** Online: the product signs in with a password of its own, and the two written in migration 001 stop working. */
export async function setRolePasswords(sql: Sql, appPassword: string): Promise<void> {
  // alter role takes no parameters, so Postgres itself quotes the password.
  const [row] = await sql`select format('alter role slipway_app password %L', ${appPassword}::text) as statement`;
  await sql.unsafe(row!.statement);
  await sql`alter role slipway_lab password null`; // nothing signs in as the lab online; without a password nobody can
}
