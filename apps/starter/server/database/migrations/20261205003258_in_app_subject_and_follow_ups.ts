import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "fe82db5fcee69839759bf20964c03f0c0ad72f95c8478e02aca8a3dbe771848d",
	to: "cce3f0056fc4a45d7043a3c6e25e56a4c36d697e4b3e7c1e827e7d856271e681",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.alterTable("in_app_messages", table => {
		{
			const column = table.specificType("mailed_at", "timestamp");
			column.nullable();
			column.comment("When an email about this unread item went out; claimed once so retries never send twice.");
		}
	});

	await knex.schema.alterTable("in_app_messages", table => {
		{
			const column = table.specificType("pushed_at", "timestamp");
			column.nullable();
			column.comment("When a push about this unread item went out; claimed once so retries never send twice.");
		}
	});

	await knex.schema.alterTable("in_app_messages", table => {
		{
			const column = table.specificType("subject", "varchar(255)");
			column.nullable();
			column.comment("What the item is about; opening it marks the item read.");
		}
	});

	await knex.schema.alterTable("in_app_messages", table => {
		table.index(["user_id", "subject"], "in_app_recipient_subject");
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
