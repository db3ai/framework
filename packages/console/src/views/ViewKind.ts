import type { Component } from 'vue';
import type { ViewRef } from '@db3.ai/app/views';

/**
 * The client half of a view kind: how a link of this kind looks in text and what opens it. The
 * component gets the view as `view` and may emit `title` (a string for the panel header) and
 * `open-view` (to follow a link inside it). Buttons a kind needs go in its own component; the
 * app adds its own through the panel's `actions` slot.
 */
export interface ViewKind {
	/** The kind in links, matching the server's `AgentViewKind.kind`. */
	kind: string;
	/** A short icon shown before links of this kind, such as an emoji or symbol. */
	icon: string;
	/** What one of these is called, such as "File"; the panel title until the view names itself. */
	label: string;
	/** Shows one view of this kind. */
	component: Component;
}

/**
 * Finds the kind a view link names among the ones an app registered.
 *
 * @param kinds - The app's kinds.
 * @param view - The view to open.
 */
export function viewKindFor(kinds: readonly ViewKind[], view: ViewRef): ViewKind | undefined {
	return kinds.find(kind => kind.kind === view.kind);
}
