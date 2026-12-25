import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "10f4209920752d671f94fd1c14a5c873fccf4f8ce2216448b1b0b13bff9bdc9f",
	to: "d1dcf877e9b897dd21bef1665578553cf5e1e7d7cce03b6625856ab0948706b5",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("auth_passkeys", table => {
		{
			const column = table.specificType("counter", "bigint unsigned");
			column.nullable();
			column.comment("Signature counter the authenticator reported last; synced passkeys keep 0.");
		}
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("credential_id", "varchar(512)");
			column.notNullable();
			column.unique();
			column.comment("WebAuthn credential id, base64url.");
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("last_challenge_at", "bigint unsigned");
			column.nullable();
			column.comment("Issue time (ms) of the last sign-in challenge it answered; older ones are refused.");
		}
		{
			const column = table.specificType("last_used_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("name", "varchar(120)");
			column.notNullable();
		}
		{
			const column = table.specificType("public_key", "longtext");
			column.notNullable();
			column.comment("COSE public key, base64url.");
		}
		{
			const column = table.specificType("removed_at", "timestamp");
			column.nullable();
			column.comment("Removed by the person; kept so an old prompt can''t add it back.");
		}
		{
			const column = table.specificType("synced", "tinyint(1)");
			column.nullable();
			column.comment("Backed up by its password manager, so it is on the person''s other devices too.");
		}
		{
			const column = table.specificType("transports", "json");
			column.nullable();
			column.comment("How the browser reaches the authenticator (internal, hybrid, usb...).");
		}
		{
			const column = table.specificType("user_id", "varchar(255)");
			column.notNullable();
		}
		table.index("user_id", "auth_passkeys_user_id_index");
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
