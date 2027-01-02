/**
 * Vault Interfaces
 *
 * Core abstractions for vault operations (read/write) across different storage backends.
 * A "vault" represents a complete collection of synced files, whether stored locally
 * (Obsidian vault) or remotely (GitHub repository, GitLab, etc.).
 */

import { FileChange, FileStates } from "./util/changeTracking";
import { FileContent } from "./util/contentEncoding";
import { BlobSha, CommitSha, TreeSha } from "./util/hashing";
import type { LocalStores } from "./localStores";

/** Discriminated return types for readFromSource() based on vault category */
type VaultReadResultMap = {
	/** Local vault result - the state, plus paths the scan deliberately skipped */
	"local": {
		state: FileStates;
		/**
		 * Files and folders the scan declined to look at (pruned VCS dirs, plugin
		 * node_modules). A baseline entry at or under one of these is absent from `state`
		 * only because it wasn't scanned, not because it was deleted. Derived fresh each
		 * scan, never persisted.
		 */
		orphanedScanPrefixes: Set<string>;
		/**
		 * The subset of skipped paths the scan tried to list and could not (`/` when the
		 * root itself failed), as opposed to paths it deliberately pruned. Surfaced to the
		 * user, since files under them are silently not syncing.
		 */
		unlistablePaths: string[];
		/**
		 * Already-tracked paths that a `.gitignore` rule now matches. They stay in `state`
		 * (a rule only gates adding new paths, as in git); reported so the user is told.
		 */
		ignoredTrackedPaths: string[];
		/**
		 * Paths the scan tried to read and could not (permissions, I/O error, a stale index entry).
		 * They are absent from `state` without being deleted, so callers must leave a stored
		 * baseline entry for one alone, and never read the absence as a local deletion.
		 */
		unreadablePaths: Array<{ path: string; error: unknown }>;
	};
	/** Remote vault result - includes commit SHA and tree SHA */
	"remote": {
		state: FileStates;
		commitSha: CommitSha;
		treeSha: TreeSha;
	};
};

/**
 * Result of reading vault state, including vault-specific metadata.
 *
 * For RemoteGitHubVault: Includes the commit SHA of the fetched state
 * For LocalVault: May be extended in future for other metadata
 */
export type VaultReadResult<T extends VaultCategory = VaultCategory> = VaultReadResultMap[T];

/**
 * Vault category: local filesystem vs remote git hosting
 */
export type VaultCategory = "local" | "remote";

/** Map vault category to its specific ApplyChangesResult type (exhaustiveness-checked) */
type ApplyChangesResultMap = {
	/** Local vault result - includes SHA computation promise */
	"local": {
		/** Promise for file SHAs (computed from in-memory content during writes).
		 * Await when ready to update local state - allows parallelization on mobile. */
		newBaselineStates: Promise<FileStates>;
		failedPaths?: string[];
	};
	/** Remote vault result - includes commit metadata and new state */
	"remote": {
		/** New commit SHA created on remote */
		commitSha: CommitSha;
		/** New tree SHA created on remote */
		treeSha: TreeSha;
		/** FileStates computed from the new tree (for cache updates) */
		newState: FileStates;
		/** Paths skipped due to a definitive or likely size rejection (413/422, or 401/403
		 * with size-related keywords). Caller must add to unpushedFiles — not in newState. */
		skippedPaths?: string[];
		/** Pre-built first-encounter notice for skipped files (includes git CLI instructions
		 * with repo/branch substituted). Show only when path is newly added to unpushedFiles. */
		skippedWarning?: string;
		/** Paths not uploaded due to a transient failure (e.g. rate limit).
		 * Caller must NOT update localShas for these — leave old SHA so they are
		 * re-detected as changed and retried on the next sync. */
		rateLimitedPaths?: string[];
	};
};

export type ApplyChangesResult<T extends VaultCategory> =
	{
		changes: FileChange[];
		/** Optional user-facing warning message to display after sync */
		userWarning?: string;
	} & ApplyChangesResultMap[T];

export type ApplyChangesOptions = {
	clashPaths?: Set<string>;
	expectedParentCommitSha?: CommitSha;
};

/** Sync-time remote pushes must say which commit they build on, so none can skip the #453 check. */
export type RemoteApplyChangesOptions = ApplyChangesOptions & { expectedParentCommitSha: CommitSha };

// ===== Vault Error Types =====

export type VaultErrorType =
  | 'network'           // General networking problem (request failure without HTTP status)
  | 'remote_not_found'  // Remote repository, branch, or access issues (404)
  | 'authentication'    // Authentication/authorization failures (401, 403)
  | 'remote_too_large'  // Remote file listing exceeds what GitHub returns in one response (truncated tree)
  | 'remote_changed'    // Remote branch moved after the sync read it (another device pushed); safe to retry
  | 'filesystem';       // Local file system errors

/**
 * Narrower cause within an 'authentication' VaultError, when GitHub's response gives us
 * a specific enough signal to say more than "check your token" (e.g. it isn't a token
 * problem at all). Absent when the response didn't distinguish — the generic message applies.
 */
export type AuthErrorSubtype =
  | 'rate_limited'  // 403 + x-ratelimit-remaining: 0 — not a credentials problem
  | 'sso_required'; // 403 + x-github-sso header — org requires SAML SSO authorization for this token

/**
 * Vault-layer error with categorized error types.
 * Use static factory methods (VaultError.network(), VaultError.remoteNotFound(), etc.) to construct.
 *
 * Message guidelines:
 * - Should actually describe the error with specifics from the error context
 * - Avoid redundant repetition of type name (e.g., not "Network error: network failed")
 * - Include useful info from the original error when available
 */
export class VaultError extends Error {
	constructor(
		public type: VaultErrorType,
		message: string,
		public details?: {
			originalError?: unknown;
			failedPaths?: string[];
			errors?: Array<{ path: string; error: unknown }>;
			/** authentication only, when distinguishable — see AuthErrorSubtype */
			authSubtype?: AuthErrorSubtype;
			/** authSubtype 'rate_limited' only: when the rate limit resets, as epoch milliseconds */
			rateLimitResetAt?: number;
			/** authSubtype 'sso_required' only: the org's SSO authorization URL, from the x-github-sso response header */
			ssoUrl?: string;
		}
	) {
		super(message);
		this.name = 'VaultError';
	}

	// Generic factory helper
	private static create(type: VaultErrorType) {
		return (message: string, details?: VaultError['details']) =>
			new VaultError(type, message, details);
	}

	/** Network/connectivity error (no HTTP status, no response, or fetch failure) */
	static network = VaultError.create('network');

	/** Remote resource not found (404 - repository, branch, etc.) */
	static remoteNotFound = VaultError.create('remote_not_found');

	/** Authentication/authorization failure (401, 403). See `details.authSubtype` for a narrower cause. */
	static authentication = VaultError.create('authentication');

	/** Remote is too large to list in one request: GitHub truncated the recursive tree */
	static remoteTooLarge = VaultError.create('remote_too_large');

	/** Remote branch moved after the sync read it, so pushing would overwrite unseen changes (#453) */
	static remoteChanged = VaultError.create('remote_changed');

	/** Local file system error (EACCES, ENOENT, etc.) */
	static filesystem = VaultError.create('filesystem');
}

/**
 * Interface for vault implementations (local or remote).
 *
 * Abstracts storage backend details, allowing FitSync to operate on any pair
 * of vaults (local/remote) without knowing implementation specifics.
 *
 * Implementations handle both read operations (state detection) and write operations
 * (applying changes), making this a complete abstraction for file storage.
 *
 * @typeParam T - Vault category ("local" | "remote") determining return type of applyChanges
 *
 * @example
 * ```typescript
 * // Initialize vaults with cached state from persisted storage
 * const localVault = new LocalVault(obsidianVault, cachedLocalState);
 * const remoteVault = new RemoteGitHubVault(octokit, cachedRemoteState);
 *
 * // Detect changes (typically in pre-sync checks)
 * const currentLocal = await localVault.readFromSource();
 * const localChanges = compareFileStates(currentLocal, baselineState);
 *
 * // Apply changes during sync - return type inferred from vault type
 * const result = await localVault.applyChanges(
 *   [{path: 'new-file.md', content: 'content'}],  // files to write
 *   ['old-file.md']                                // files to delete
 * );
 * // result.newBaselineStates is available (ApplyChangesResult<"local">)
 *
 * // Update vault cache after sync (scan and update internal state atomically)
 * const newLocalState = await localVault.readFromSource();
 * // Save to persistent cache
 * await saveToCache({localShas: newLocalState});
 * ```
 */
export interface IVault<T extends VaultCategory> {
	// ===== Read Operations =====

	/**
	 * Scan source and return the current scanned state with vault-specific metadata.
	 *
	 * For LocalVault: Scans all files in Obsidian vault
	 * For RemoteGitHubVault: Fetches tree from GitHub API and includes commit SHA
	 *
	 * @returns The scanned state and vault-specific metadata
	 */
	readFromSource(): Promise<VaultReadResult<T>>;

	/**
	 * Read file content for a specific path
	 *
	 * For RemoteGitHubVault, returns content as of last readFromSource() for performance (does NOT force fresh remote fetch).
	 *
	 * Callers can use FileContent's toBase64() or toPlainText() helpers to get the content
	 * in the desired format without worrying about the source encoding.
	 *
	 * @param path - File path
	 * @returns File content with runtime encoding tag
	 */
	readFileContent(path: string): Promise<FileContent>;

	// ===== Write Operations (Applying Changes) =====

	/**
	 * Apply a batch of changes (writes and deletes)
	 *
	 * For LocalVault: Applies changes to Obsidian vault files
	 *   - Converts FileContent to base64 and writes via Obsidian API
	 *   - Returns newBaselineStates for efficient state updates
	 *   - Clash files written to _fit/ subdirectory, SHA computed for original path
	 *
	 * For RemoteGitHubVault: Creates a single commit with all changes
	 *   - Uses FileContent's existing encoding (plaintext or base64)
	 *   - Returns new commitSha and treeSha
	 *   - Ignores clashPaths (remote doesn't have _fit/ concept)
	 *
	 * @param filesToWrite - Files to write or update with their ORIGINAL paths
	 * @param filesToDelete - Files to delete (original paths)
	 * @param options.clashPaths - Set of paths that should be written as clash files.
	 *   For LocalVault: writes to `_fit/{path}` but computes SHA for `{path}`.
	 *   For RemoteVault: ignored (no clash concept on remote).
	 * @param options.expectedParentCommitSha - RemoteVault only: the commit the sync read. If the
	 *   branch has moved since, throws `VaultError.remoteChanged` instead of committing on top of
	 *   changes the sync never saw (#453). LocalVault ignores it.
	 * @returns Operations performed and vault-specific metadata (type determined by T)
	 */
	applyChanges(
		filesToWrite: Array<{path: string, content: FileContent}>,
		filesToDelete: Array<string>,
		options?: ApplyChangesOptions
	): Promise<ApplyChangesResult<T>>;

	// ===== Metadata =====

	/**
	 * Check if path should be included in state tracking.
	 *
	 * Returns false for paths that CANNOT be read reliably due to storage backend
	 * limitations (e.g., LocalVault cannot read hidden files via Obsidian Vault API).
	 *
	 * This is separate from sync policy decisions (handled by caller):
	 * - shouldTrackState: "Can this vault implementation reliably read this path?"
	 * - Fit.shouldSyncPath: "Should we sync this path between local and remote?"
	 *
	 * Example: _fit/ directory
	 * - LocalVault.shouldTrackState('_fit/file.md') → true (can read it)
	 * - RemoteGitHubVault.shouldTrackState('_fit/file.md') → true (can read it)
	 * - Fit.shouldSyncPath('_fit/file.md') → false (shouldn't sync it)
	 *
	 * @param path - File path to check
	 * @returns true if this vault implementation can reliably track the path
	 */
	shouldTrackState(path: string): boolean;
}

/**
 * What FitSync needs from the remote side beyond IVault. `Fit.remoteVault` is always one of
 * these, so callers never null-check it: before credentials exist it is an
 * UnconfiguredRemoteVault, and `isConfigured` says which one it is.
 */
export interface IRemoteVault extends IVault<"remote"> {
	/** False only for UnconfiguredRemoteVault, whose every operation throws. */
	readonly isConfigured: boolean;

	/** @param ignoreCache - Refetch even when the remote commit matches the cached one */
	readFromSource(ignoreCache?: boolean): Promise<VaultReadResult<"remote">>;

	/** Read a file's content by blob SHA rather than by its current path */
	readFileBlobBySha(sha: BlobSha): Promise<FileContent>;

	/** Replace the remote tree with an empty commit; null if it was already empty */
	clear(): Promise<LocalStores | null>;

	/** As IVault.applyChanges, but `expectedParentCommitSha` is required (see ApplyChangesOptions). */
	applyChanges(
		filesToWrite: Array<{path: string, content: FileContent}>,
		filesToDelete: Array<string>,
		options: RemoteApplyChangesOptions
	): Promise<ApplyChangesResult<"remote">>;
}
