/** Projects the declared expected result for one viewer in the shared navigation fixture. */
export function expectedNavigation(fixture, viewer, scoped = false) {
	const result = { apps: [], unavailable: viewer.unavailable ? [fixture.appId] : [] };
	if (!viewer.visible) return result;
	const badge = { count: viewer.count, label: `${viewer.count} assigned labels` };
	const live = viewer.mode === 'live';
	result.apps.push({
		appId: fixture.appId,
		name: fixture.name,
		icon: fixture.icon,
		items: live ? [{ ...fixture.items[0], badge }, ...fixture.items.slice(1)] : fixture.items,
		...(live ? { badge, description: scoped ? 'Labels in this workspace' : 'Labels assigned to you' } : {}),
	});
	return result;
}
