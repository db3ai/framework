import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "d6acce8208a59eab224ce3541ca6d6158985ea42ad7606ae8ec812a0f33adc67",
	to: "b8fb7d7c9f0fcc283e82c25e36af07e05d1ab27aed07b255ab6537c4edb32813",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("billing_accounts", table => {
		{
			const column = table.specificType("auto_top_up", "json");
			column.nullable();
			column.comment("Packs bought automatically when a wallet bucket runs low: [{ wallet, bucket, pack }].");
		}
		{
			const column = table.specificType("card_brand", "varchar(40)");
			column.nullable();
		}
		{
			const column = table.specificType("card_country", "varchar(2)");
			column.nullable();
		}
		{
			const column = table.specificType("card_exp_month", "int unsigned");
			column.nullable();
		}
		{
			const column = table.specificType("card_exp_year", "int unsigned");
			column.nullable();
		}
		{
			const column = table.specificType("card_fingerprint", "varchar(255)");
			column.nullable();
			column.comment("Same value for the same card across accounts.");
		}
		{
			const column = table.specificType("card_last4", "varchar(4)");
			column.nullable();
		}
		{
			const column = table.specificType("complimentary", "tinyint(1)");
			column.notNullable();
			column.defaultTo(0);
			column.comment("Everything is free: usage is recorded and invoiced as normal, and each charge is paid at once without the provider.");
		}
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("first_paid_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("owner_id", "varchar(255)");
			column.notNullable();
			column.unique();
			column.comment("App id of the billed owner, for example an organization id.");
		}
		{
			const column = table.specificType("past_due_since", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("plan", "varchar(120)");
			column.nullable();
			column.comment("Plan key from db3/billing.json plans; null for none.");
		}
		{
			const column = table.specificType("provider_customer_id", "varchar(255)");
			column.nullable();
			column.unique();
			column.comment("Payment provider customer id.");
		}
		{
			const column = table.specificType("spend_limit", "int unsigned");
			column.nullable();
			column.comment("Monthly limit override in minor units; null uses the config default.");
		}
		{
			const column = table.specificType("status", "varchar(255)");
			column.notNullable();
			column.defaultTo("none");
			column.comment("Stored standing; past_due becomes suspended once graceDays pass.");
		}
		{
			const column = table.specificType("suspended_reason", "varchar(255)");
			column.nullable();
		}
		{
			const column = table.specificType("updated_at", "timestamp");
			column.nullable();
		}
		table.index("card_fingerprint", "billing_accounts_card_fingerprint_index");
		table.comment("Billing standing, provider customer and saved card per billed owner.");
	});

	await knex.schema.createTable("billing_usage_spans", table => {
		{
			const column = table.specificType("account_id", "varchar(26)");
			column.notNullable();
		}
		{
			const column = table.specificType("ended_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("price", "varchar(120)");
			column.notNullable();
		}
		{
			const column = table.specificType("resource_id", "varchar(255)");
			column.notNullable();
		}
		{
			const column = table.specificType("started_at", "timestamp");
			column.notNullable();
		}
		table.index(["account_id", "resource_id", "ended_at"], "billing_usage_open");
		table.comment("Resource run spans billed by hour (month prices) or day; hours are worked out at invoice time.");
	});

	await knex.schema.createTable("billing_uses", table => {
		{
			const column = table.specificType("account_id", "varchar(26)");
			column.notNullable();
		}
		{
			const column = table.specificType("at", "timestamp");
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
			const column = table.specificType("price", "varchar(120)");
			column.notNullable();
		}
		{
			const column = table.specificType("quantity", "int unsigned");
			column.notNullable();
		}
		table.index("account_id", "billing_uses_account_id_index");
		table.index("at", "billing_uses_at_index");
		table.comment("Counted uses of per-use prices.");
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
