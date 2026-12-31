import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "72a0235bebbbb31d31f1c2e8e2399f5b31ac6f312ba954e9165d477a998974e1",
	to: "df008b62a2c85a9ba5a579dd7a26f21e61050c629a72a1a213ca985de87adcf1",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("notification_preferences", table => {
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("level", "varchar(16)");
			column.notNullable();
			column.comment("everything, important or inApp.");
		}
		{
			const column = table.specificType("updated_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("user_id", "varchar(255)");
			column.notNullable();
			column.unique();
		}
		table.comment("Which notifications may reach each user outside the app.");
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
