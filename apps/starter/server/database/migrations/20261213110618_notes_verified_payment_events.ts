import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "e69ff15ed7a9774122b75fe7a1afa0f5a2a4f8e86f032303b9bfeec2a8e1bf77",
	to: "17c20e8f03cf8b59a559bc2f64b5619a68707d73e8f8257727176208e33ca042",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("billing_events", table => {
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("error", "varchar(1000)");
			column.nullable();
		}
		{
			const column = table.specificType("event", "json");
			column.notNullable();
		}
		{
			const column = table.specificType("event_id", "varchar(255)");
			column.notNullable();
			column.unique();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("processed_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("type", "varchar(120)");
			column.notNullable();
		}
		table.comment("Verified payment provider events; unique by provider event id.");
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
