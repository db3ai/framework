import { describe, expect, it } from 'vitest';
import { parseViewLink, viewLink } from '@db3.ai/app/views';

describe('view links', () => {
	it('round-trips a kind, an id and an optional version', () => {
		expect(viewLink({ kind: 'file', id: '01JABCDEFGHJKMNPQRSTVWXYZ0' })).toBe('view:file/01JABCDEFGHJKMNPQRSTVWXYZ0');
		expect(parseViewLink('view:file/01JABCDEFGHJKMNPQRSTVWXYZ0@01JZZZZZZZZZZZZZZZZZZZZZZZ')).toEqual({ kind: 'file', id: '01JABCDEFGHJKMNPQRSTVWXYZ0', version: '01JZZZZZZZZZZZZZZZZZZZZZZZ' });
		expect(parseViewLink('view:preview/production')).toEqual({ kind: 'preview', id: 'production' });
	});

	it('refuses anything that is not a well formed view link', () => {
		for (const href of ['https://example.com', 'javascript:alert(1)', 'view:File/x', 'view:file/', 'view:file/a/b', 'view:file/a b', 'view:file/x@', 'view:file/<x>']) expect(parseViewLink(href)).toBeNull();
		expect(() => viewLink({ kind: 'file', id: '../x y' })).toThrow();
	});
});
