// Tenant-scoped and system-scoped transactions. The settings are transaction-local, so a pooled
// connection never carries one tenant's identity into the next caller's work.
import type { Sql, TransactionSql } from 'postgres';
import type { TenantId } from '../core/types.ts';

export type { Sql };
export type Tx = TransactionSql;

/** Runs fn in one transaction that sees only this tenant's rows. */
export function withTenant<T>(sql: Sql, tenantId: TenantId, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`select set_config('app.tenant_id', ${tenantId}, true)`;
    return fn(tx);
  }) as Promise<T>;
}

/** Runs fn in one transaction that sees every tenant's rows. For the worker and the sweep, never a request. */
export function withSystem<T>(sql: Sql, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`select set_config('app.system', 'on', true)`;
    return fn(tx);
  }) as Promise<T>;
}
