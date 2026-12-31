/** The caller authorizes the report and supplies its actual row count. */
export default interface Exports {
	/** Choose a delivery method before starting work. Invalid counts throw. */
	plan(rows: number): 'download' | 'queue';
}
