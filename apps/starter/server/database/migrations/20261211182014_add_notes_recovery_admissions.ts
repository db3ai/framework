import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "abfa02284762012623023d2f0c6649267b8df468f1e963d88ca98889b21db2d2",
	to: "3a78dff2b3916cc281a18de8f6425ff29d456ad28c8c36d28422d0c38de6d1fb",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("notes_recovery_admissions", table => {
		{
			const column = table.specificType("id", "varchar(64)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("next_at", "timestamp");
			column.nullable();
		}
		table.index("next_at", "notes_recovery_admissions_next_at_index");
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
