/** Physical columns are zero-based. A spread always begins on its left page. */
export function spreadStart(page: number, total: number, columns: number): number {
	const target = Math.max(0, Math.min(Math.trunc(page), total - 1));
	return target - target % columns;
}

/** Find the first item whose last line reaches this column without measuring the whole book. */
export function firstOnPage(count: number, page: number, lastColumn: (index: number) => number): number {
	let low = 0;
	let high = count;
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		if (lastColumn(middle) < page) low = middle + 1;
		else high = middle;
	}
	return low;
}

/** A deliberate one-finger horizontal gesture turns one spread. */
export function swipeDirection(dx: number, dy: number): number {
	return Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.5 ? -Math.sign(dx) : 0;
}
