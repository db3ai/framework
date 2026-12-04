import { inject, type InjectionKey, type Ref } from 'vue';

/** Where a view kind's own buttons go in the panel header, so a view needs no toolbar row. */
export const VIEW_PANEL_TOOLS: InjectionKey<Ref<HTMLElement | undefined>> = Symbol('view panel tools');

/** The header element a kind teleports its buttons into; undefined outside a ViewPanel. */
export function useViewPanelTools(): Ref<HTMLElement | undefined> | undefined {
	return inject(VIEW_PANEL_TOOLS, undefined);
}
