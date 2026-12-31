import type { Knex } from 'knex';

/** MariaDB applies the widening as a single non-transactional DDL statement. */
export const config = { transaction: false };

/** Previous application versions can read and write the widened columns. */
export const phase = 'expand';

/** Records the Notes schema before and after both timestamp columns widen. */
export const schema = {
	from: '9b0a58d733c5017896f541d2db55c50b1a876ea428ef33dbab25c7d2128dd5af',
	to: '10f4209920752d671f94fd1c14a5c873fccf4f8ce2216448b1b0b13bff9bdc9f',
};

/** Preserves stored instants and nulls while accepting millisecond values. */
export async function up(knex: Knex): Promise<void> {
	await knex.raw(`ALTER TABLE notes
		MODIFY COLUMN created_at TIMESTAMP(3) NULL DEFAULT NULL,
		MODIFY COLUMN updated_at TIMESTAMP(3) NULL DEFAULT NULL`);
}

/** Keeps millisecond values available during application rollback. */
export async function down(_knex: Knex): Promise<void> {
	throw new Error('Keep the widened Notes columns to preserve stored milliseconds.');
}
