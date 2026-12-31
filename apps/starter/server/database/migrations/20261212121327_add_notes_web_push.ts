import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "cefd19f280e641a04d53cb37f318031e3d34536177bd5bd93b42fb916847c35a",
	to: "67b846ee24032a3520eadf179a94e7c7922956373c997f60dabbf08d0bc3473c",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("push_subscriptions", table => {
		{
			const column = table.specificType("auth", "varchar(64)");
			column.notNullable();
		}
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("endpoint", "longtext");
			column.notNullable();
			column.comment("Push service URL chosen by the browser.");
		}
		{
			const column = table.specificType("endpoint_hash", "varchar(64)");
			column.notNullable();
			column.unique();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("label", "varchar(120)");
			column.nullable();
			column.comment("Readable device name, such as \"Chrome on macOS\".");
		}
		{
			const column = table.specificType("last_used_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("p256dh", "varchar(128)");
			column.notNullable();
		}
		{
			const column = table.specificType("user_id", "varchar(255)");
			column.notNullable();
		}
		table.index("user_id", "push_subscriptions_user_id_index");
		table.comment("Browsers and devices that receive web push notifications for a user.");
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
