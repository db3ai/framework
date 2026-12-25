import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "b8fb7d7c9f0fcc283e82c25e36af07e05d1ab27aed07b255ab6537c4edb32813",
	to: "b2f237aa28c6ab9cfa986308b86e1418aac8bb84f0960a1b8be57ffa433f7288",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("billing_credit_allowances", table => {
		{
			const column = table.specificType("account_id", "varchar(26)");
			column.notNullable();
		}
		{
			const column = table.specificType("anchor", "timestamp");
			column.nullable();
			column.comment("Periods count monthly from here; null follows calendar months (the owner bill).");
		}
		{
			const column = table.specificType("bucket", "varchar(120)");
			column.notNullable();
		}
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("credits", "int unsigned");
			column.notNullable();
		}
		{
			const column = table.specificType("first_period", "varchar(255)");
			column.notNullable();
			column.defaultTo("full");
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("paused_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("resumed", "tinyint(1)");
			column.notNullable();
			column.defaultTo(0);
			column.comment("startedAt is a resume, which is always prorated.");
		}
		{
			const column = table.specificType("started_at", "timestamp");
			column.notNullable();
			column.comment("When it began or last resumed; that period may be prorated.");
		}
		{
			const column = table.specificType("updated_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("wallet", "varchar(191)");
			column.nullable();
			column.comment("App-chosen split of the owner, such as website:42; null for the owner itself.");
		}
		table.index(["account_id", "wallet", "bucket"], "billing_credit_allowances_wallet");
		table.comment("Monthly use-or-lose credits per wallet and bucket.");
	});

	await knex.schema.createTable("billing_credit_grants", table => {
		{
			const column = table.specificType("account_id", "varchar(26)");
			column.notNullable();
		}
		{
			const column = table.specificType("bucket", "varchar(120)");
			column.notNullable();
		}
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("credits", "int unsigned");
			column.notNullable();
		}
		{
			const column = table.specificType("expires_at", "timestamp");
			column.nullable();
			column.comment("Null: lasts until spent.");
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("key", "varchar(255)");
			column.notNullable();
			column.unique();
		}
		{
			const column = table.specificType("remaining", "int unsigned");
			column.notNullable();
			column.comment("Credits not yet spent.");
		}
		{
			const column = table.specificType("source", "varchar(120)");
			column.notNullable();
			column.comment("pack, allowance, coupon, admin, owed, ...");
		}
		{
			const column = table.specificType("wallet", "varchar(191)");
			column.nullable();
			column.comment("App-chosen split of the owner, such as website:42; null for the owner itself.");
		}
		table.index(["account_id", "wallet", "bucket"], "billing_credit_grants_wallet");
		table.comment("Credits granted to a wallet, with what is left of them and when they expire.");
	});

	await knex.schema.createTable("billing_credit_holds", table => {
		{
			const column = table.specificType("account_id", "varchar(26)");
			column.notNullable();
		}
		{
			const column = table.specificType("bucket", "varchar(120)");
			column.notNullable();
		}
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("credits", "int unsigned");
			column.notNullable();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("key", "varchar(255)");
			column.notNullable();
			column.unique();
		}
		{
			const column = table.specificType("until", "timestamp");
			column.notNullable();
		}
		{
			const column = table.specificType("wallet", "varchar(191)");
			column.nullable();
			column.comment("App-chosen split of the owner, such as website:42; null for the owner itself.");
		}
		table.index(["account_id", "wallet", "bucket"], "billing_credit_holds_wallet");
		table.comment("Credits set aside for running work so parallel work cannot spend them twice.");
	});

	await knex.schema.createTable("billing_credit_spends", table => {
		{
			const column = table.specificType("account_id", "varchar(26)");
			column.notNullable();
		}
		{
			const column = table.specificType("allocations", "json");
			column.notNullable();
		}
		{
			const column = table.specificType("bucket", "varchar(120)");
			column.notNullable();
		}
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("credits", "int unsigned");
			column.notNullable();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("key", "varchar(255)");
			column.notNullable();
			column.unique();
		}
		{
			const column = table.specificType("owed", "int unsigned");
			column.notNullable();
			column.defaultTo(0);
			column.comment("Part of credits no grant paid yet; the next grant pays it.");
		}
		{
			const column = table.specificType("refunded_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("source", "varchar(120)");
			column.notNullable();
			column.comment("What spent the credits, such as an app id or agent name.");
		}
		{
			const column = table.specificType("wallet", "varchar(191)");
			column.nullable();
			column.comment("App-chosen split of the owner, such as website:42; null for the owner itself.");
		}
		table.index("created_at", "billing_credit_spends_created_at_index");
		table.index(["account_id", "wallet", "bucket"], "billing_credit_spends_wallet");
		table.comment("Credits spent by keyed work, the grants that paid them and any shortfall still owed.");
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
