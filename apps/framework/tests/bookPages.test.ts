import test from 'node:test';
import assert from 'node:assert/strict';
import { firstOnPage, spreadStart, swipeDirection } from '../client/bookPages';

test('the final leaf stays reachable in single pages and odd or even spreads', () => {
	for (const columns of [1, 2]) {
		for (const total of [1, 4, 5, 1024]) {
			assert.equal(spreadStart(-1, total, columns), 0);
			const seen: number[] = [];
			for (let page = 0; page < total; page += columns) {
				const start = spreadStart(page, total, columns);
				for (let i = start; i < Math.min(start + columns, total); i++) seen.push(i);
			}
			assert.deepEqual(seen, Array.from({ length: total }, (_, i) => i));
			assert.equal(spreadStart(total + 1, total, columns), spreadStart(total - 1, total, columns));
		}
	}
});

test('a bookmark locates text inside a long code example without walking every line', () => {
	const columns = [1, 1, 1, 6, 7];
	assert.equal(firstOnPage(columns.length, 4, i => columns[i]!), 3);
	assert.equal(firstOnPage(columns.length, 8, i => columns[i]!), columns.length);
	let checks = 0;
	assert.equal(firstOnPage(50000, 42, i => {
		checks++;
		return Math.floor(i / 1000);
	}), 42000);
	assert.ok(checks < 20);
});

test('short and vertical touches keep the page still', () => {
	assert.equal(swipeDirection(21, 3), 0);
	assert.equal(swipeDirection(69, 82), 0);
	assert.equal(swipeDirection(-88, 12), 1);
	assert.equal(swipeDirection(84, -8), -1);
});
