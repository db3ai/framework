import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "67b846ee24032a3520eadf179a94e7c7922956373c997f60dabbf08d0bc3473c",
	to: "5df83df0ee138ea21cff006b3396bd9ea774c0e23b552091267c873bfb0cf862",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("notes_workspaces", table => {
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("memo", "longtext");
			column.nullable();
		}
		{
			const column = table.specificType("name", "varchar(80)");
			column.notNullable();
		}
		{
			const column = table.specificType("owner", "varchar(26)");
			column.notNullable();
		}
	});
}

/**
 * Refuses automatic rollback because generated MariaDB DDL is forward-only.
 *
 * @param _knex - Unused Knex connection supplied by the migration runner.
 * @returns Promise that always rejects before performing database DDL.
 */
export function down(_knex: Knex): Promise<void> {
	return Promise.reject(new Error('Generated database migrations are forward-only.'));
}
