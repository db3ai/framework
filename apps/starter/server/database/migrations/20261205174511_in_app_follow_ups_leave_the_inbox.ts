import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Schema models no longer use. It stays until a later release drops it (db:make-migration --drop-retired). */
export const retired = [{"kind":"drop_column","tableName":"in_app_messages","columnName":"mailed_at"},{"kind":"drop_column","tableName":"in_app_messages","columnName":"pushed_at"}];

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "cce3f0056fc4a45d7043a3c6e25e56a4c36d697e4b3e7c1e827e7d856271e681",
	to: "5a945eeac81a11e2e9a1a737e484aeec10d110a8263ee3662e60544a674b65d7",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	// Nothing runs: retired schema stays until a later release drops it.
	void knex;
}

/**
 * Refuses automatic rollback because generated MariaDB DDL is forward-only.
 *
 * @param _knex - Unused Knex connection supplied by the migration runner.
 * @returns Promise that always rejects before performing database DDL.
 */
export async function down(_knex: Knex): Promise<void> {
	throw new Error('Generated database migrations are forward-only.');
}
