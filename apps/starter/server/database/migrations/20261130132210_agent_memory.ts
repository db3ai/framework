import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "b766f6f5c14cc4e982c05bd7968d12807132c490a90b833db0b58fb4d6658d4f",
	to: "ba8cbedff35b496c7f4bd1b6c251b8ee78b01aa92bda520207861e6b47b9c0ec",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("ai_memories", table => {
		{
			const column = table.specificType("content", "longtext");
			column.notNullable();
		}
		{
			const column = table.specificType("conversation_id", "varchar(26)");
			column.nullable();
		}
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("scope_id", "varchar(191)");
			column.notNullable();
		}
		{
			const column = table.specificType("subject", "varchar(120)");
			column.notNullable();
		}
		{
			const column = table.specificType("updated_at", "timestamp");
			column.nullable();
		}
		table.unique(["scope_id", "subject"], "ai_memories_scope_subject_unique");
	});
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
