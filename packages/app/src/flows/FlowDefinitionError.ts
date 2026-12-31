/**
 * One actionable validation issue found in a serialized flow definition.
 */
export interface FlowDefinitionIssue {
	/** Definition path associated with the issue. */
	path: string;
	/** Human-readable explanation. */
	message: string;
}

/**
 * Error thrown when a flow definition cannot be compiled safely.
 */
export class FlowDefinitionError extends Error {
	/**
	 * Creates an aggregate validation error.
	 *
	 * @param issues - Actionable definition issues.
	 */
	constructor(public readonly issues: FlowDefinitionIssue[]) {
		super(issues.map(issue => `${issue.path}: ${issue.message}`).join('\n'));
		this.name = 'FlowDefinitionError';
	}
}

/** The configured source provider no longer contains the requested workflow. */
export class FlowDefinitionNotFoundError extends Error {
	/** Retains the lookup key for callers that need to report diagnostics privately. */
	constructor(readonly key: string) {
		super(`Flow definition "${key}" was not found.`);
		this.name = 'FlowDefinitionNotFoundError';
	}
}

/** Input rejected before a graph or its queue deliveries can be admitted. */
export class FlowRunInputError extends Error {
	/** Retains the original validation cause and its message for existing callers. */
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = 'FlowRunInputError';
	}
}
