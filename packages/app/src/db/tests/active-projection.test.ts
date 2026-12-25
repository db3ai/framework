import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	ActiveProjection,
	ActiveRecord,
	type ProjectionFieldBuilder,
} from '../index';
import {
	TestAccount,
	TestPost,
} from './fixtures/models';

class SharedProjectionSource extends ActiveRecord.define({
	table: 'joined_projection_sources',
	/** Models source conversion, including a field hidden from every public projection. */
	fields: field => ({
		id: field.ulid(),
		title: field.string(),
		createdAt: field.timestamp({ column: 'created_at' }),
		privateCode: field.string({ column: 'private_code', hidden: true }),
	}),
}) {}

class SharedProjection extends ActiveProjection {
	/** Selects portable source fields and aliases for the shared conformance rows. */
	static override fields(field: ProjectionFieldBuilder) {
		return {
			...field.fromModel(SharedProjectionSource, { aliases: { title: 'joined_title', createdAt: 'joined_at' } }),
			...field.fromModel(TestAccount, {
				fields: ['name', 'password', 'notes'], except: ['notes'], prefix: 'author',
				aliases: { name: 'author_name', password: 'author_password' }, defaults: { name: 'Unknown' },
			}),
			unselectedId: field.from(SharedProjectionSource, 'id', { alias: 'unselected_id' }),
		};
	}
}

class PostSummaryProjection extends ActiveProjection {
	static override table = 'post_summary';

	static override fields(field: ProjectionFieldBuilder) {
		return {
			...field.fromModel(TestPost, {
				fields: ['id', 'title', 'metadata', 'createdAt'],
			}),

			authorEmail: field.from(TestAccount, 'email', {
				alias: 'author_email',
			}),

			authorName: field.from(TestAccount, 'name', {
				alias: 'author_name',
				default: 'Unknown',
			}),
		};
	}

	declare id: string | null;
	declare title: string | null;
	declare metadata: unknown;
	declare createdAt: Date | null;
	declare authorEmail: string | null;
	declare authorName: string | null;
}

describe('ActiveProjection', () => {
	it('preserves aliases, nulls and hidden fields in the shared projection cases', () => {
		const fixture = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/projections-v1.json', import.meta.url), 'utf8'));
		expect(fixture.version).toBe(1);
		const rows = SharedProjection.fromDbRows(fixture.rows);
		expect(rows.map(row => row.toJSON())).toEqual(fixture.display);
		expect(rows[0]!.toAppData().createdAt).toBeInstanceOf(Date);
		expect(rows[0]!.toAppData()).not.toHaveProperty('privateCode');
	});

	it('hydrates display data through reused source model fields', () => {
		const projected = PostSummaryProjection.fromDb({
			id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
			title: 'Projection Test',
			metadata_json: '{"published":true,"labels":["joined"]}',
			created_at: '2026-06-18T12:00:00.000Z',
			author_email: 'author@example.com',
		});

		expect(projected.title).toBe('Projection Test');
		expect(projected.authorEmail).toBe('author@example.com');
		expect(projected.authorName).toBe('Unknown');
		expect(projected.toAppData()).toMatchObject({
			title: 'Projection Test',
			metadata: {
				published: true,
				labels: ['joined'],
			},
			createdAt: expect.any(Date),
			authorEmail: 'author@example.com',
			authorName: 'Unknown',
		});
		expect(projected.toDisplayData()).toMatchObject({
			title: 'Projection Test',
			metadata: {
				published: true,
				labels: ['joined'],
			},
			createdAt: '2026-06-18T12:00:00.000Z',
			authorEmail: 'author@example.com',
			authorName: 'Unknown',
		});
	});
});
