import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "92da2b5ef91b6951b833a49b0d40973e6bbeca3e124dab6e4c5b507849704f60",
	to: "b766f6f5c14cc4e982c05bd7968d12807132c490a90b833db0b58fb4d6658d4f",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.alterTable("ai_conversations", table => {
		{
			const column = table.specificType("icon", "varchar(16)");
			column.nullable();
			column.comment("One emoji for scanning lists.");
		}
	});

	await knex.schema.alterTable("ai_conversations", table => {
		{
			const column = table.specificType("summary", "longtext");
			column.nullable();
			column.comment("AI-written summary for lists and later conversations.");
		}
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
