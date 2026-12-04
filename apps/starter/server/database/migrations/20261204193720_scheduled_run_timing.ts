import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "ba8cbedff35b496c7f4bd1b6c251b8ee78b01aa92bda520207861e6b47b9c0ec",
	to: "fe82db5fcee69839759bf20964c03f0c0ad72f95c8478e02aca8a3dbe771848d",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.alterTable("scheduled_occurrences", table => {
		{
			const column = table.specificType("timing", "varchar(120)");
			column.nullable();
			column.comment("The schedule timing in words when this run was queued, such as \"Daily at 05:00 UTC\".");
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
