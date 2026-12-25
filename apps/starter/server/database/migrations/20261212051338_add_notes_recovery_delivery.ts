import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "df008b62a2c85a9ba5a579dd7a26f21e61050c629a72a1a213ca985de87adcf1",
	to: "cefd19f280e641a04d53cb37f318031e3d34536177bd5bd93b42fb916847c35a",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("notes_recovery_deliveries", table => {
		{
			const column = table.specificType("deadline_at", "timestamp");
			column.notNullable();
		}
		{
			const column = table.specificType("id", "varchar(36)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("sealed", "longtext");
			column.nullable();
		}
		{
			const column = table.specificType("settled", "tinyint(1)");
			column.notNullable();
			column.defaultTo(0);
		}
		table.index("deadline_at", "notes_recovery_deliveries_deadline_at_index");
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
