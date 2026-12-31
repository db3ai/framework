import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "5df83df0ee138ea21cff006b3396bd9ea774c0e23b552091267c873bfb0cf862",
	to: "fbaf110387eebefdf3ec29b01812fa36881a387531fd1878765b3f8f925bcf1d",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("notes_ai_output_holds", table => {
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("held_tokens", "int unsigned");
			column.notNullable();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("model", "varchar(255)");
			column.notNullable();
		}
		{
			const column = table.specificType("note_id", "varchar(26)");
			column.notNullable();
		}
		{
			const column = table.specificType("owner_id", "varchar(26)");
			column.notNullable();
		}
		{
			const column = table.specificType("provider", "varchar(32)");
			column.notNullable();
		}
		{
			const column = table.specificType("provider_status", "int unsigned");
			column.nullable();
		}
		{
			const column = table.specificType("reported_tokens", "int unsigned");
			column.nullable();
		}
		{
			const column = table.specificType("request_id", "varchar(26)");
			column.nullable();
		}
		{
			const column = table.specificType("root_request_id", "varchar(26)");
			column.nullable();
		}
		{
			const column = table.specificType("settled_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("state", "varchar(16)");
			column.notNullable();
		}
		table.index("note_id", "notes_ai_output_holds_note_id_index");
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
