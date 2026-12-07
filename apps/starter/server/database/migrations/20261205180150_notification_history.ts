import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Schema models no longer use. It stays until a later release drops it (db:make-migration --drop-retired). */
export const retired = [{"kind":"drop_column","tableName":"in_app_messages","columnName":"mailed_at"},{"kind":"drop_column","tableName":"in_app_messages","columnName":"pushed_at"}];

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "cce3f0056fc4a45d7043a3c6e25e56a4c36d697e4b3e7c1e827e7d856271e681",
	to: "49fb510a632e2417e14e7a01b7ede3f1e20a2233bfe005f212d8cc0d2ae4d1a3",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("notifications", table => {
		{
			const column = table.specificType("address", "varchar(320)");
			column.notNullable();
			column.comment("Where it went: email address, Slack user, phone number, or user id for inApp and push.");
		}
		{
			const column = table.specificType("channel", "varchar(40)");
			column.notNullable();
			column.comment("inApp, mail, push or an app channel such as slack.");
		}
		{
			const column = table.specificType("content", "json");
			column.nullable();
			column.comment("The message as its channel driver stores it; null when the driver or the type keeps none.");
		}
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("error", "varchar(1000)");
			column.nullable();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("in_app_id", "varchar(26)");
			column.nullable();
			column.comment("The in-app item, or the one a held send waits on.");
		}
		{
			const column = table.specificType("notification_key", "varchar(255)");
			column.nullable();
			column.comment("The notification key, when it has one.");
		}
		{
			const column = table.specificType("reference", "varchar(255)");
			column.nullable();
			column.comment("The provider message id, when returned.");
		}
		{
			const column = table.specificType("sent_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("status", "varchar(16)");
			column.notNullable();
			column.comment("held, sending, sent, failed or skipped (read first).");
		}
		{
			const column = table.specificType("type", "varchar(120)");
			column.notNullable();
		}
		{
			const column = table.specificType("updated_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("user_id", "varchar(255)");
			column.notNullable();
		}
		table.unique(["in_app_id", "channel"], "notifications_item_channel");
		table.index(["user_id", "type"], "notifications_user_type");
		table.comment("Every notification sent, one row per channel: where it went, what it said and what happened.");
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
