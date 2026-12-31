import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "d1dcf877e9b897dd21bef1665578553cf5e1e7d7cce03b6625856ab0948706b5",
	to: "de0df5fe7947d210acdc32719198d3e9008ad80aaa84092db591654148560a98",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.alterTable("billing_accounts", table => {
		{
			const column = table.specificType("currency", "varchar(3)");
			column.nullable();
			column.comment("Lower-case ISO 4217 code the owner pays in; null pays in the main currency of db3/billing.json.");
		}
	});

	await knex.schema.alterTable("billing_accounts", table => {
		{
			const column = table.specificType("currency_locked_at", "timestamp");
			column.nullable();
			column.comment("When the first charge or checkout went to the provider; the currency cannot change after it.");
		}
	});

	await knex.schema.alterTable("billing_accounts", table => {
		{
			const column = table.specificType("spend_limit", "int unsigned");
			column.nullable();
			column.comment("Monthly limit override in minor units of the account currency; null uses the config default.");
			column.alter({ alterNullable: false, alterType: false });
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
