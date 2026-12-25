import { SubApp, type AppNavigation, type AppNavigationContext } from '@db3.ai/app/apps';
import { workspaceAppId, workspaceFeatureRoutes } from '../../server/http/noteWorkspaceApi';

/** Registers the workspace memo through the same discovery path as other Notes apps. */
export default class App extends SubApp {
	static override routes = workspaceFeatureRoutes;

	/** Shows the memo link only when the selected workspace has the plugin enabled. */
	override async navigation(context: AppNavigationContext): Promise<AppNavigation | null> {
		const id = context.organisationId;
		if (!id || !await this.app.apps.plugins.isActive(workspaceAppId, { type: 'organization', id })) return null;
		return { items: [{ id: 'memo', label: 'Memo', path: '' }] };
	}
}
