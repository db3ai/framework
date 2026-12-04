import { defineComponent, h, type PropType } from 'vue';
import type { ViewRef } from '@db3.ai/app/views';
import type { ViewKind } from '../ViewKind';
import FileView from './FileView.vue';

/** Options for {@link fileViewKind}. */
export interface FileViewKindOptions {
	/**
	 * The address of a file or version on the app's download route, such as
	 * `id => \`/api/apps/notes/files/${id}\``.
	 */
	url(id: string): string;
	/** Icons for links inside Markdown files. */
	viewIcon?(kind: string): string | undefined;
}

/**
 * The client half of the `file` kind: shows files an agent wrote or a person attached, read
 * from an app route that declares `download`. Markdown, HTML prototypes, SVG, Mermaid diagrams,
 * images, CSV tables and text are shown; anything else is offered as a download.
 *
 * @example
 * const kinds = [fileViewKind({ url: id => `/api/apps/notes/projects/${project}/files/${id}` })];
 */
export function fileViewKind(options: FileViewKindOptions): ViewKind {
	return {
		kind: 'file',
		icon: '▤',
		label: 'File',
		component: defineComponent({
			name: 'FileViewKind',
			props: { view: { type: Object as PropType<ViewRef>, required: true } },
			emits: ['title', 'open-view'],
			setup: (props, { emit }) => () => h(FileView, { view: props.view, url: options.url, viewIcon: options.viewIcon, onTitle: (title: string) => emit('title', title), onOpenView: (view: ViewRef) => emit('open-view', view) }),
		}),
	};
}
