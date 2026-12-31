import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "b2f237aa28c6ab9cfa986308b86e1418aac8bb84f0960a1b8be57ffa433f7288",
	to: "e69ff15ed7a9774122b75fe7a1afa0f5a2a4f8e86f032303b9bfeec2a8e1bf77",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("billing_charges", table => {
		{
			const column = table.specificType("account_id", "varchar(26)");
			column.notNullable();
		}
		{
			const column = table.specificType("amount", "int unsigned");
			column.notNullable();
			column.comment("Minor units.");
		}
		{
			const column = table.specificType("bucket", "varchar(120)");
			column.nullable();
			column.comment("Credit bucket for credit packs.");
		}
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("credits", "int unsigned");
			column.nullable();
			column.comment("Credits granted when paid.");
		}
		{
			const column = table.specificType("currency", "varchar(3)");
			column.notNullable();
		}
		{
			const column = table.specificType("failure_reason", "varchar(255)");
			column.nullable();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("idempotency_key", "varchar(255)");
			column.notNullable();
			column.unique();
			column.comment("invoice:{account}:{YYYY-MM} or credits:{id}; also the provider idempotency key.");
		}
		{
			const column = table.specificType("invoice_customer_id", "varchar(255)");
			column.nullable();
			column.comment("Frozen invoice customer for retries after an uncertain charge.");
		}
		{
			const column = table.specificType("kind", "varchar(255)");
			column.notNullable();
		}
		{
			const column = table.specificType("lines", "json");
			column.nullable();
		}
		{
			const column = table.specificType("paid_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("pay_url", "varchar(2048)");
			column.nullable();
		}
		{
			const column = table.specificType("period_start", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("provider_id", "varchar(255)");
			column.nullable();
			column.unique();
		}
		{
			const column = table.specificType("state", "varchar(255)");
			column.notNullable();
			column.defaultTo("pending");
		}
		{
			const column = table.specificType("wallet", "varchar(191)");
			column.nullable();
			column.comment("Wallet a credit pack goes to; empty for the owner itself.");
		}
		table.index("account_id", "billing_charges_account_id_index");
		table.comment("Monthly usage invoices and credit pack payments, with their provider ids and outcome.");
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
