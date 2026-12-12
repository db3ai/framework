/**
 * Outcome of one shell command run inside a coding workspace.
 */
export interface CodingCommandResult {
	/** Standard output, already bounded by the workspace. */
	stdout: string;
	/** Standard error, already bounded by the workspace. */
	stderr: string;
	/** Process exit code, or null when the process was killed or never started. */
	exitCode: number | null;
	/** True when the workspace stopped the command at its time limit. */
	timedOut: boolean;
}

/** How one command runs: its time limit, what stops it, and where its output streams. */
export interface CodingCommandRunOptions {
	/** Time limit; the workspace stops the command and its children when it passes. */
	timeoutMs: number;
	/** Stops the command and its children when aborted. */
	signal?: AbortSignal;
	/** Receives output as the command prints it. */
	onOutput?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void;
}

/**
 * Where a coding agent's code lives: a runner container, a desktop folder or a test
 * directory. Paths arrive relative and validated; the implementation owns isolation.
 */
export interface CodingWorkspace {
	/**
	 * Runs one shell command from the workspace root. Call `onOutput` with each piece of stdout
	 * and stderr as it arrives, so the agent and people see a long command's output while it
	 * runs; a workspace that cannot stream may skip it and return everything at the end.
	 */
	run(command: string, options: CodingCommandRunOptions): Promise<CodingCommandResult>;

	/** Reads a UTF-8 text file, or null when it does not exist. */
	readFile(path: string): Promise<string | null>;

	/** Creates or replaces a UTF-8 text file, with its parent folders. */
	writeFile(path: string, content: string): Promise<void>;

	/** Removes a file. */
	deleteFile(path: string): Promise<void>;

	/**
	 * Reads an image's bytes for `view_image`, or null when it does not exist. The path is
	 * relative to the workspace root or absolute, such as a screenshot outside the source;
	 * reading is no wider than what `run` can already read. Refuse files over `maxBytes`.
	 * `readImageThroughShell(this, path, maxBytes)` implements it with `run`.
	 */
	readImage(path: string, maxBytes: number): Promise<Uint8Array | null>;
}
