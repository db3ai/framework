import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "cd38b04fb0693051ad760ecd290467806784a78d6f10d188a6ea2634cd30c319",
	to: "9b0a58d733c5017896f541d2db55c50b1a876ea428ef33dbab25c7d2128dd5af",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.alterTable("notes_workspaces", table => {
		{
			const column = table.specificType("integration_settings", "longtext");
			column.nullable();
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
