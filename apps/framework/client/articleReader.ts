/**
 * Load the guide catalogue and reading controls together on the first article
 * or search. Keep imports into this module dynamic in the browser shell.
 */
export { default as Workspace } from './components/DocsWorkspace.vue';
export { documentationCommands, findArticle } from './docs';
