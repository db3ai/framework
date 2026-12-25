import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "dd1e17ac0b1a5ae1cc4c644e9f15dc0502e49e97dfe0108ae5181f1bc0773caa",
	to: "574ed24e7ef23e93377b684346f56069498a95a0a74c27723c3b7cb2c6b5190b",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.alterTable("media_files", table => {
		{
			const column = table.specificType("retired_at", "timestamp");
			column.nullable();
			column.comment("Time a versioned item made this file unavailable while its bytes await deletion.");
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
