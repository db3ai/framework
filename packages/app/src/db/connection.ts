import 'dotenv/config';
import knex, { type Knex } from 'knex';
import type { ConnectionOptions, TypeCastField, TypeCastNext } from 'mysql2';
import { utcDate } from '@db3.ai/pure/dates';
import { env } from '../config/env';
import {
	rememberDatabaseDialect,
	resolveDatabaseDialect,
	vectorFromDbValue,
	type DatabaseDialect,
} from './dialects';

let database: Knex | null = null;

/** Connection hooks used to configure the underlying SQL drivers. */
interface PooledConnection {
	config?: Pick<ConnectionOptions, 'typeCast'>;
	setTypeParser?: (oid: number, parser: (value: string) => Date | null) => void;
	query(sql: string, callback: (error: Error | null) => void): void;
}

/**
 * Reads a required environment variable for database connection setup.
 */
function requiredEnv(name: string): string {
	const value = process.env[name];

	if (!value) {
		throw new Error(`Missing required database environment variable ${name}.`);
	}

	return value;
}

/**
 * Builds a Knex connection value from the current process environment.
 */
function databaseConnection(dialect: DatabaseDialect): Knex.Config['connection'] {
	if (process.env.DATABASE_URL) {
		const url = new URL(process.env.DATABASE_URL);
		if (dialect.name !== 'postgres') url.searchParams.set('timezone', 'Z');
		return url.toString();
	}

	return {
		...(dialect.name !== 'postgres' ? { timezone: 'Z' } : {}),
		host: process.env.DB_HOST || '127.0.0.1',
		port: Number(process.env.DB_PORT || dialect.defaultPort),
		user: process.env.DB_USER || 'root',
		password: process.env.DB_PASSWORD || '',
		database: requiredEnv('DB_DATABASE'),
	};
}

/** Reads native VECTOR bytes so MySQL preserves SQL NULL during text protocol decoding. */
function castMySQLVector(field: TypeCastField, next: TypeCastNext): unknown {
	return field.type === 'VECTOR' ? vectorFromDbValue(field.buffer()) : next();
}

/** Resolves the shared pool limits before Knex creates the application client. */
function databasePoolLimits(): { min: number; max: number } {
	const min = env.integer('DB_POOL_MIN', 0);
	const max = env.integer('DB_POOL_MAX', 10);
	if (max < 1 || max > 2_147_483_647) {
		throw new Error('DB_POOL_MAX must be an integer from 1 to 2147483647.');
	}
	if (min < 0 || min > max) {
		throw new Error('DB_POOL_MIN must be between zero and DB_POOL_MAX.');
	}
	return { min, max };
}

/**
 * Returns the shared application database connection.
 */
export function db(): Knex {
	if (!database) {
		const dialect = resolveDatabaseDialect();

		database = knex({
			client: dialect.knexClient,
			connection: databaseConnection(dialect),
			pool: {
				...databasePoolLimits(),
				/** Configures driver decoding and initializes each pooled connection in UTC. */
				afterCreate(connection: PooledConnection, done: (error: Error | null, connection: PooledConnection) => void) {
					if (dialect.name === 'postgres') connection.setTypeParser?.(1114, utcDate);
					if (dialect.name === 'mysql' && connection.config?.typeCast === true) {
						connection.config.typeCast = castMySQLVector;
					}
					connection.query(dialect.name === 'postgres' ? "SET TIME ZONE 'UTC'" : "SET time_zone = '+00:00'", error => done(error, connection));
				},
			},
		});
		rememberDatabaseDialect(database, dialect);
	}

	return database;
}

/**
 * Closes and clears the shared application database connection.
 */
export async function destroyDatabase(): Promise<void> {
	if (!database) return;

	await database.destroy();
	database = null;
}
