/**
 * GitHub Remote Vault
 *
 * Implements IVault for GitHub repository trees.
 * Encapsulates all GitHub API operations for file state management.
 */

import { LocalStores } from "@/localStores";
import { Octokit } from "@octokit/core";
import { retry } from "@octokit/plugin-retry";
import { apiBaseUrl } from "./remotes/githubHost";
import { ApplyChangesOptions, ApplyChangesResult, IRemoteVault, VaultError, VaultReadResult } from "./vault";
import { FileChange, FileStates } from "./util/changeTracking";
import { BlobSha, CommitSha, EMPTY_TREE_SHA, TreeSha } from "./util/hashing";
import { Content, FileContent } from "./util/contentEncoding";
import { detectNormalizationIssues, isSafeRemotePath } from "./util/filePath";
import { withSlowOperationMonitoring } from "./util/asyncMonitoring";
import { fitLogger } from "./logger";
import { detectSuspiciousCorrespondence } from "./util/pathPattern";
import * as Encryption from "./encryption";

/**
 * Keywords that suggest a 401/403 blob rejection is size-related rather than transient.
 * Used heuristically — absence does not guarantee the file is small enough to push.
 */
const LARGE_FILE_ERROR_KEYWORDS = ['too large', 'exceeds', 'blob is over', 'size limit'];

/**
 * Represents a node in GitHub's git tree structure
 * Maps to GitHub API tree object format
 */
export type TreeNode = {
	path: string,
	mode: "100644" | "100755" | "040000" | "160000" | "120000" | undefined
} & (
	| { type: "commit", sha: CommitSha | null }
	| { type: "blob", sha: BlobSha | null }
	| { type: "tree", sha: TreeSha | null }
	| { type: undefined, sha: null }
);

/**
 * Remote vault implementation for GitHub repositories.
 *
 * Encapsulates GitHub-specific operations:
 * - Fetching repository tree state via Octokit
 * - Computing file SHAs from GitHub blobs
 * - Remote change detection
 * - Push/commit operations for applying changes
 *
 * Architecture:
 * - Read operations: Fetch tree state from GitHub API
 * - Write operations: Create blobs/trees/commits and update refs
 * - No filtering logic: Caller (Fit) is responsible for filtering paths before calling vault methods
 *
 * Future: Create RemoteGitLabVault, RemoteGiteaVault as additional implementations.
 *
 * See docs/architecture.md for how vaults fit into the sync engine.
 */
export class RemoteGitHubVault implements IRemoteVault {
	readonly isConfigured = true;
	private octokit: Octokit;
	private owner: string;
	private repo: string;
	private branch: string;
	private headers: {[k: string]: string};
	private deviceName: string;
	private repoExistsCache: boolean | null = null;

	// Internal cache for remote state optimization
	// Avoids redundant API calls when remote hasn't changed
	private latestKnownCommitSha: CommitSha | null = null;
	private latestKnownState: FileStates | null = null;
	// Paths in latestKnownState whose tree entry is a symlink (mode 120000). Diagnostic only:
	// they are still synced as regular files holding the link target (see docs/sync-scenario-matrix.md).
	private latestKnownSymlinkPaths: Set<string> = new Set();

	/** @param githubHost - Hostname to sync with, e.g. "github.com" or a GitHub Enterprise Server */
	constructor(
		pat: string,
		owner: string,
		repo: string,
		branch: string,
		deviceName: string,
		githubHost: string
	) {
		// Use Octokit with retry plugin for enhanced rate limiting handling
		const OctokitWithRetry = Octokit.plugin(retry);
		this.octokit = new OctokitWithRetry({
			auth: pat,
			baseUrl: apiBaseUrl(githubHost)
			// Retry plugin operates silently - users will simply experience fewer rate limit errors
			// Future: Could add verbose logging option to plugin settings
		});

		this.owner = owner;
		this.repo = repo;
		this.branch = branch;
		this.deviceName = deviceName;

		// Headers to disable GitHub API caching (prevents read-after-write inconsistency)
		// See: https://github.com/octokit/octokit.js/issues/890
		this.headers = {
			"If-None-Match": '',
			'X-GitHub-Api-Version': '2022-11-28'
		};
	}

	// ===== Accessors =====

	getOwner(): string {
		return this.owner;
	}

	getRepo(): string {
		return this.repo;
	}

	getBranch(): string {
		return this.branch;
	}

	// ===== Error Handling =====

	/**
	 * Wrap octokit errors and convert to VaultError for consistent error handling.
	 *
	 * @param error - The error from octokit
	 * @param notFoundStrategy - How to handle 404 errors:
	 *   - 'repo': 404 means repository doesn't exist
	 *   - 'repo-or-branch': 404 could be repo or branch (calls checkRepoExists to distinguish)
	 *   - 'ignore': Don't treat 404 specially, re-throw as generic error
	 */
	private async wrapOctokitError(
		error: unknown,
		notFoundStrategy: 'repo' | 'repo-or-branch' | 'ignore'
	): Promise<never> {
		const errorObj = error as { status?: number | null; response?: unknown; message?: string; request?: { method?: string; url?: string } };

		// Non-Octokit errors (plugin bugs, ReferenceErrors, etc.) — re-throw without misclassifying as network.
		// Octokit errors always have a numeric status (HTTP errors) or a 'request' property (network failures).
		const hasNumericStatus = typeof errorObj.status === 'number';
		const hasOctokitRequest = error != null && typeof error === 'object' && 'request' in error;
		if (!hasNumericStatus && !hasOctokitRequest) {
			throw error;
		}

		fitLogger.log('.. ❌ [RemoteVault] GitHub API request failed', {
			status: errorObj.status ?? null,
			method: errorObj.request?.method,
			url: errorObj.request?.url,
			message: errorObj.message,
		});

		// No status or no response indicates network/connectivity issue
		if (errorObj.status === null || errorObj.status === undefined || !errorObj.response) {
			throw VaultError.network(
				errorObj.message || "Couldn't reach GitHub API",
				{ originalError: error }
			);
		}

		// 404: Resource not found - handle based on strategy
		if (errorObj.status === 404 && notFoundStrategy !== 'ignore') {
			let detailMessage: string;

			if (notFoundStrategy === 'repo') {
				detailMessage = `Repository '${this.owner}/${this.repo}' not found`;
			} else {
				// repo-or-branch: Try to distinguish
				try {
					detailMessage = await this.checkRepoExists()
						? `Branch '${this.branch}' not found on repository '${this.owner}/${this.repo}'`
						: `Repository '${this.owner}/${this.repo}' not found`;
				} catch (_repoError) {
					// checkRepoExists failed (403, network, etc.) - use generic message
					detailMessage = `Repository '${this.owner}/${this.repo}' or branch '${this.branch}' not found`;
				}
			}

			throw VaultError.remoteNotFound(detailMessage, { originalError: error });
		}

		// 401/403: Authentication/authorization failures. A 403 in particular can mean
		// several unrelated things (rate limiting, org SSO enforcement, or an actual
		// permission/token problem) — GitHub already tells us which via response headers,
		// so check those for a narrower cause before defaulting to "check your token".
		if (errorObj.status === 401 || errorObj.status === 403) {
			const headers = (errorObj.response as { headers?: Record<string, string> } | undefined)?.headers ?? {};

			if (errorObj.status === 403 && headers['x-ratelimit-remaining'] === '0') {
				const resetHeader = headers['x-ratelimit-reset'];
				const resetAt = resetHeader ? Number(resetHeader) * 1000 : undefined;
				throw VaultError.authentication(
					errorObj.message || 'GitHub API rate limit exceeded',
					{ originalError: error, authSubtype: 'rate_limited', rateLimitResetAt: resetAt }
				);
			}

			const ssoHeader = errorObj.status === 403 ? headers['x-github-sso'] : undefined;
			const ssoUrlMatch = ssoHeader?.match(/url=(\S+)/);
			if (ssoUrlMatch) {
				throw VaultError.authentication(
					errorObj.message || 'Organization requires SSO authorization for this token',
					{ originalError: error, authSubtype: 'sso_required', ssoUrl: ssoUrlMatch[1] }
				);
			}

			throw VaultError.authentication(
				errorObj.message || 'Authentication failed',
				{ originalError: error }
			);
		}

		// Other errors: re-throw as-is
		throw error;
	}

	/**
	 * Returns true if the HTTP status code indicates a per-blob failure that applyChanges
	 * should handle specially rather than propagating as a sync-aborting VaultError.
	 *
	 * 413/422: definitive size rejection — route to unpushedFiles.
	 * 401/403: ambiguous — could be size-based policy or a transient failure (rate limit,
	 *          secondary rate limit, etc.). applyChanges discriminates via keyword check.
	 *
	 * Excluded: 429 and 5xx codes — handled by the retry plugin before reaching here.
	 */
	private isBlobRejectionStatus(status: number): boolean {
		return [401, 403, 413, 422].includes(status);
	}

	// ===== Read Operations =====

	/**
	 * Fetch commit SHA and tree SHA in one API call
	 * More efficient than separate getRef() + getCommit() calls
	 */
	public async getLatestCommitAndTreeSha(): Promise<{ commitSha: CommitSha; treeSha: TreeSha }> {
		try {
			const {data: commit} = await this.octokit.request(
				`GET /repos/{owner}/{repo}/commits/{ref}`, {
					owner: this.owner,
					repo: this.repo,
					ref: this.branch,
					headers: this.headers
				});
			return {
				commitSha: commit.sha as CommitSha,
				treeSha: commit.commit.tree.sha as TreeSha
			};
		} catch (error) {
			return await this.wrapOctokitError(error, 'repo-or-branch');
		}
	}

	/**
	 * Get the git tree for a given tree SHA
	 */
	private async getTree(tree_sha: TreeSha): Promise<TreeNode[]> {
		let tree;
		try {
			({ data: tree } = await this.octokit.request(
				`GET /repos/{owner}/{repo}/git/trees/{tree_sha}`, {
					owner: this.owner,
					repo: this.repo,
					tree_sha,
					recursive: 'true',
					headers: this.headers
				}));
		} catch (error) {
			return await this.wrapOctokitError(error, 'repo-or-branch');
		}
		// GitHub caps a recursive tree (about 100,000 entries or 7 MB) and sets `truncated` instead
		// of failing. Files missing from a cut-off tree would read as remote deletions and be
		// deleted locally, so stop the sync.
		if (tree.truncated) {
			throw VaultError.remoteTooLarge(
				'The remote repository has too many files for FIT to list in one request ' +
				'(GitHub returned only part of the file list, which can happen above about 100,000 files or 7 MB). ' +
				'Sync stopped so that no files are deleted by mistake.'
			);
		}
		return tree.tree as TreeNode[];
	}


	/**
	 * Read file content from GitHub by path.
	 *
	 * Note: Returns file content as of the last readFromSource() call. Does NOT force a
	 * fresh remote fetch. Caller should call readFromSource() first if they need the
	 * latest remote state.
	 *
	 * @param path - File path to read
	 * @throws Error if remote state not yet fetched or file not found in remote state
	 */
	async readFileContent(path: string): Promise<FileContent> {
		// Look up blob SHA from cached state
		if (this.latestKnownState === null) {
			throw new Error(
				`Remote repository state not yet loaded. Cannot read file '${path}'. ` +
				`Sync operation should call readFromSource() first.`
			);
		}

		const blobSha = this.latestKnownState[path];
		if (!blobSha) {
			throw new Error(
				`File '${path}' does not exist in remote repository ` +
				`(commit ${this.latestKnownCommitSha || 'unknown'} on ${this.owner}/${this.repo}).`
			);
		}
		if (this.latestKnownSymlinkPaths.has(path)) {
			fitLogger.log(
				`⚠️ [RemoteVault] Reading remote symlink '${path}' as a regular file: its content is the link target path, not the target's content`
			);
		}

		// Fetch blob content from GitHub
		// GitHub API ALWAYS returns content as base64, regardless of file type
		try {
			const { data: blob } = await this.octokit.request(
				`GET /repos/{owner}/{repo}/git/blobs/{file_sha}`, {
					owner: this.owner,
					repo: this.repo,
					file_sha: blobSha,
					headers: this.headers
				});
			if (typeof blob.content !== 'string') {
				throw new Error(
					`Cannot read '${path}': blob content is ${typeof blob.content} (encoding: '${blob.encoding ?? 'unknown'}'). ` +
					`GitHub may not support this blob format.`
				);
			}
			let content = blob.content;
			if (Encryption.isEnabled()) {
				content = await Encryption.decryptContent(content);
			}
			return FileContent.fromBase64(content);
		} catch (error) {
			// Blob not found (404) is a data error, not a vault-level error
			// Network/auth errors still converted to VaultError
			return await this.wrapOctokitError(error, 'ignore');
		}
	}

	// ===== Write Operations =====

	/**
	 * Create a blob on GitHub from content
	 */
	private async createBlob(content: string, encoding: string): Promise<BlobSha> {
		try {
			if (Encryption.isEnabled()) {
				if (encoding === "utf-8") {
					encoding = "base64";
					content = Content.encodeToBase64(content);
				}
				content = await Encryption.encryptContent(content);
			}
			const {data: blob} = await withSlowOperationMonitoring(
				this.octokit.request(
					`POST /repos/{owner}/{repo}/git/blobs`, {
						owner: this.owner,
						repo: this.repo,
						content,
						encoding,
						headers: this.headers
					}),
				'GitHub blob creation'
			);
			return blob.sha as BlobSha;
		} catch (error) {
			const status = (error as { status?: number }).status;
			// Re-throw so applyChanges can treat this as a skippable file rejection.
			// wrapOctokitError would lose the status code by converting to VaultError.
			if (typeof status === 'number' && this.isBlobRejectionStatus(status)) {
				throw error;
			}
			return await this.wrapOctokitError(error, 'repo');
		}
	}

	/**
	 * Create a tree node for a file change.
	 * Creates blob from content and returns tree node, or null if no change needed.
	 *
	 * @param path - File path
	 * @param content - File content (base64 for binary, raw text otherwise) or null for deletion
	 * @param currentState - Current remote FileStates (for optimization - skip if unchanged)
	 * @returns TreeNode to include in commit, or null if no change needed
	 */
	private async createTreeNodeFromContent(
		path: string,
		content: FileContent | null,
		currentState: FileStates
	): Promise<TreeNode | null> {
		// Deletion case (content is null)
		if (content === null) {
			// Skip deletion if file doesn't exist on remote
			if (!(path in currentState)) {
				return null;
			}
			return {
				path,
				mode: '100644',
				type: 'blob',
				sha: null  // null SHA indicates deletion
			};
		}

		// Addition/modification case
		const rawContentObj = content.toRaw();
		const rawContent = rawContentObj.content;
		const encoding = rawContentObj.encoding === 'base64' ? 'base64' : 'utf-8';
		const blobSha = await this.createBlob(rawContent, encoding);

		// Skip if file on remote is identical
		if (currentState[path] === blobSha) {
			return null;
		}

		return {
			path: path,
			mode: '100644',
			type: 'blob',
			sha: blobSha,
		};
	}

	/**
	 * Create a new tree from tree nodes
	 * @returns Object with treeSha and optional userWarning if encoding corruption detected
	 */
	private async createTree(
		treeNodes: TreeNode[],
		base_tree_sha: TreeSha
	): Promise<{ treeSha: TreeSha; userWarning?: string }> {
		try {
			// Diagnostic logging: capture intended paths BEFORE any corruption (Issue #51)
			// Tree nodes are created correctly in JavaScript memory (UTF-16 strings)
			// Corruption happens during HTTP request encoding (JSON serialization → bytes)
			const pathsWeIntendedToSend = treeNodes.map(n => n.path).filter(Boolean);
			let updatedTree: TreeNode[] = treeNodes;

			if (Encryption.isEnabled()) {
				updatedTree = await Promise.all(
					treeNodes.map(async (node) => ({
						...node,
						path: await Encryption.encryptPath(node.path)
					}))
				);
			}

			const {data: newTree} = await this.octokit.request(
				`POST /repos/{owner}/{repo}/git/trees`, {
					owner: this.owner,
					repo: this.repo,
					tree: updatedTree,
					base_tree: base_tree_sha,
					headers: this.headers
				}
			);

			// Diagnostic logging: compare INTENDED paths vs echoed paths to detect encoding corruption
			// GitHub echoes back what it received, so if it differs from what we intended to send,
			// we know corruption happened during the request (UTF-8→GBK encoding issue)
			// Note: GitHub API does NOT guarantee response order, so we match by pattern instead of index
			const echoedPaths = newTree.tree?.map((n: {path?: string}) => n.path).filter((p): p is string => !!p) ?? [];
			const suspiciousMatches: Array<{intended: string, echoed: string, pattern: string}> = [];

			const intendedPathsSet = new Set(pathsWeIntendedToSend);
			const echoedPathsSet = new Set(echoedPaths);

			// Find paths that were intended but are not present verbatim in the echoed response.
			// These are candidates for having been corrupted.
			for (const intended of intendedPathsSet) {
				if (echoedPathsSet.has(intended)) {
					continue; // Path was sent and received correctly.
				}

				// This path is missing. Check if any of the echoed paths are a corrupted version of it.
				for (const echoed of echoedPathsSet) {
					const match = detectSuspiciousCorrespondence(intended, echoed);
					if (match) {
						suspiciousMatches.push({ intended, echoed, pattern: match.pattern });
						// Once a match is found, we can stop checking this intended path against other echoed paths.
						break;
					}
				}
			}

			let userWarning: string | undefined;

			if (suspiciousMatches.length > 0) {
				const enc = new TextEncoder();
				const details = suspiciousMatches.map(({intended, echoed, pattern}) => ({
					intended,
					echoed,
					pattern,
					intendedBytes: Array.from(enc.encode(intended)),
					echoedBytes: Array.from(enc.encode(echoed))
				}));

				fitLogger.log(
					`🔴 [RemoteVault] Encoding corruption detected during upload!\n` +
					`Attempted to upload ${suspiciousMatches.length} file(s) but GitHub received different paths:\n` +
					suspiciousMatches.map(({intended, echoed, pattern}) =>
						`  - Intended: "${intended}" → Received: "${echoed}"\n    Pattern match: "${pattern}" = "${pattern}" ✅`
					).join('\n') +
					`\nThis indicates UTF-8→GBK corruption during request encoding. See logs and Issue #51.`,
					{ details, issue: 'https://github.com/joshuakto/fit/issues/51' }
				);

				// Create user warning for immediate notification
				userWarning = `🔴 Upload Encoding Corruption Detected!\n` +
					`${suspiciousMatches.length} file(s) uploaded with corrupted names to GitHub.\n` +
					`Check debug logs immediately and report to Issue #51.\n\n` +
					`Affected files:\n` +
					suspiciousMatches.map(({intended, echoed}) =>
						`  • "${intended}" became "${echoed}"`
					).join('\n');
			}

			return { treeSha: newTree.sha as TreeSha, userWarning };
		} catch (error) {
			return await this.wrapOctokitError(error, 'repo');
		}
	}

	/**
	 * Create a commit pointing to a tree
	 */
	public async createCommit(treeSha: TreeSha, parentSha: CommitSha): Promise<CommitSha> {
		const message = `Commit from ${this.deviceName} on ${new Date().toLocaleString()}`;
		try {
			const { data: createdCommit } = await this.octokit.request(
				`POST /repos/{owner}/{repo}/git/commits`, {
					owner: this.owner,
					repo: this.repo,
					message,
					tree: treeSha,
					parents: [parentSha],
					headers: this.headers
				});
			return createdCommit.sha as CommitSha;
		} catch (error: unknown) {
			return await this.wrapOctokitError(error, 'repo');
		}
	}

	/**
	 * Update branch reference to point to new commit
	 */
	public async updateRef(sha: string, ref: string = `heads/${this.branch}`): Promise<string> {
		try {
			const { data: updatedRef } = await this.octokit.request(
				`PATCH /repos/{owner}/{repo}/git/refs/{ref}`, {
					owner: this.owner,
					repo: this.repo,
					ref,
					sha,
					headers: this.headers
				});
			return updatedRef.object.sha;
		} catch (error: unknown) {
			return await this.wrapOctokitError(error, 'repo-or-branch');
		}
	}

	private remoteChangedError(expected: CommitSha, actual: CommitSha | null): VaultError {
		fitLogger.log('.. ⚠️ [RemoteVault] Branch moved during sync, not pushing', { expected, actual });
		return VaultError.remoteChanged(
			'Another device pushed while this sync was running',
			{ originalError: { expected, actual } }
		);
	}

	/** GitHub answers a non-forced ref update that isn't a fast-forward with 422. */
	private isNonFastForward(error: unknown): boolean {
		const original = error instanceof VaultError ? error.details?.originalError : error;
		const { status, message } = (original ?? {}) as { status?: number; message?: string };
		return status === 422 && /fast[- ]forward/i.test(message ?? '');
	}

	// ===== GitHub Utility Operations (not part of IVault) =====

	/**
	 * Fetch file content by blob SHA, bypassing path lookup.
	 * Use when you need a specific historical version (e.g. merge base from lastFetchedRemoteShas).
	 */
	async readFileBlobBySha(sha: BlobSha): Promise<FileContent> {
		try {
			const { data: blob } = await this.octokit.request(
				`GET /repos/{owner}/{repo}/git/blobs/{file_sha}`, {
					owner: this.owner,
					repo: this.repo,
					file_sha: sha,
					headers: this.headers
				});
			if (typeof blob.content !== 'string') {
				throw new Error(`Blob ${sha}: unexpected content type ${typeof blob.content}`);
			}
			let content = blob.content;
			if (Encryption.isEnabled()) {
				content = await Encryption.decryptContent(content);
			}
			return FileContent.fromBase64(content);
		} catch (error) {
			return await this.wrapOctokitError(error, 'ignore');
		}
	}

	/**
	 * Check if repository exists and is accessible
	 * Result is cached to avoid repeated API calls during error handling.
	 * @returns true if repository exists, false if 404 (not found)
	 * @throws VaultError for non-404 errors (auth, network, etc.)
	 */
	private async checkRepoExists(): Promise<boolean> {
		if (this.repoExistsCache !== null) {
			return this.repoExistsCache;
		}

		try {
			await this.octokit.request(`GET /repos/{owner}/{repo}`, {
				owner: this.owner,
				repo: this.repo,
				headers: this.headers
			});
			this.repoExistsCache = true;
			return true;
		} catch (error) {
			const errorObj = error as { status?: number };
			if (errorObj.status === 404) {
				this.repoExistsCache = false;
				return false;
			}
			// Non-404 errors: wrap and throw
			return await this.wrapOctokitError(error, 'ignore');
		}
	}

	// ===== IVault Implementation =====

	/**
	 * Apply a batch of changes to remote (creates commit and pushes)
	 * This is the primary write operation - creates a single commit with all changes
	 * Accepts PlainTextContent for text files or Base64Content for binary files
	 *
	 * @param options.clashPaths - Ignored by RemoteVault (no _fit/ concept on remote)
	 */
	async applyChanges(
		filesToWrite: Array<{path: string, content: FileContent}>,
		filesToDelete: Array<string>,
		options?: ApplyChangesOptions
	): Promise<ApplyChangesResult<"remote">> {
		// Note: clashPaths is ignored - remote doesn't have _fit/ directory concept
		// Get current state using cache when available
		const { state: currentState, commitSha: parentCommitSha, treeSha: parentTreeSha } = await this.readFromSource();
		// A push with nothing to write or delete commits nothing, so it can't overwrite anything.
		const expected = options?.expectedParentCommitSha;
		const hasChanges = filesToWrite.length > 0 || filesToDelete.length > 0;
		if (expected && hasChanges && expected !== parentCommitSha) {
			throw this.remoteChangedError(expected, parentCommitSha);
		}

		for (const path of filesToWrite.map(f => f.path).filter(p => this.latestKnownSymlinkPaths.has(p))) {
			fitLogger.log(`⚠️ [RemoteVault] Pushing '${path}' over a remote symlink: it will be replaced by a regular file (mode 100644)`);
		}
		for (const path of filesToDelete.filter(p => this.latestKnownSymlinkPaths.has(p))) {
			fitLogger.log(`⚠️ [RemoteVault] Deleting remote symlink '${path}'`);
		}

		// Create tree nodes for all changes, tracking metadata for error handling
		const operations: Array<{
			path: string;
			sizeBytes: number | null;
			promise: Promise<TreeNode | null>;
		}> = [];

		// Process file writes/updates
		for (const {path, content} of filesToWrite) {
			operations.push({
				path,
				sizeBytes: content.size(),
				promise: this.createTreeNodeFromContent(path, content, currentState)
			});
		}

		// Process file deletions
		for (const path of filesToDelete) {
			operations.push({
				path,
				sizeBytes: null,  // No size for deletions
				promise: this.createTreeNodeFromContent(path, null, currentState)
			});
		}

		// Wait for all tree nodes, collecting both successes and failures
		const results = await Promise.allSettled(operations.map(op => op.promise));

		// Extract successful nodes, collect per-file errors, and bucket special rejections.
		// Three rejection buckets:
		//   skippedFiles    — definitive or likely size rejection (→ unpushedFiles, manual git)
		//   retriableFiles  — ambiguous 401/403 without size keywords (→ retry next sync)
		//   perFileErrors   — everything else (→ abort sync)
		const treeNodes: TreeNode[] = [];
		const perFileErrors: Array<{ path: string; error: unknown }> = [];
		const skippedFiles: Array<{ path: string; sizeMB: string; heuristic: boolean }> = [];
		const retriableFiles: Array<{ path: string }> = [];

		results.forEach((result, index) => {
			const { path, sizeBytes } = operations[index];
			if (result.status === 'fulfilled' && result.value !== null) {
				treeNodes.push(result.value);
				return;
			}
			if (result.status !== 'rejected') return;

			const error = result.reason;
			const errorObj = error as { status?: number; message?: string };
			const status = errorObj.status;

			if (typeof status !== 'number' || !this.isBlobRejectionStatus(status)) {
				perFileErrors.push({ path, error });
				return;
			}

			// 413/422: unambiguous size rejection codes — route directly to unpushedFiles
			if (status === 413 || status === 422) {
				if (sizeBytes !== null) {
					skippedFiles.push({ path, sizeMB: (sizeBytes / (1024 * 1024)).toFixed(1), heuristic: false });
				}
				return;
			}

			// 401/403: ambiguous — check message for size keywords since GitHub reuses 403
			// for both size-based policy enforcement and transient failures (rate limits)
			const message = errorObj.message ?? '';
			const looksLikeSize = LARGE_FILE_ERROR_KEYWORDS.some(kw => message.toLowerCase().includes(kw));
			if (looksLikeSize && sizeBytes !== null) {
				skippedFiles.push({ path, sizeMB: (sizeBytes / (1024 * 1024)).toFixed(1), heuristic: true });
			} else {
				retriableFiles.push({ path });
				// Diagnostic: large file rejected with 401/403 but no matching keywords —
				// may be a new size-limit message variant not yet in LARGE_FILE_ERROR_KEYWORDS.
				if (sizeBytes !== null && sizeBytes > 15 * 1024 * 1024) {
					fitLogger.log(
						`[RemoteVault] Large file (~${(sizeBytes / (1024 * 1024)).toFixed(1)} MB) rejected with ${status} ` +
						`but no known size-limit keywords found in the error response. ` +
						`If this file consistently fails to sync, it may be too large for the GitHub API. ` +
						`Share this log entry to help improve detection. Full error: "${message}"`,
						{ path, status, sizeBytes }
					);
				}
			}
		});

		// Non-blob-rejection errors abort the sync entirely
		if (perFileErrors.length > 0) {
			const failedPaths = perFileErrors.map(e => e.path);
			throw VaultError.network(
				`Failed to process ${perFileErrors.length} file(s) for remote upload`,
				{ errors: perFileErrors, failedPaths }
			);
		}

		// Build first-encounter warning for skipped files (shown by caller only when
		// the file is newly added to unpushedFiles, not on every subsequent sync)
		let skippedPathsList: string[] | undefined;
		let skippedWarning: string | undefined;
		if (skippedFiles.length > 0) {
			skippedPathsList = skippedFiles.map(f => f.path);
			const heuristicCount = skippedFiles.filter(f => f.heuristic).length;
			const fileLines = skippedFiles.map(f => {
				const note = f.heuristic ? ' (size-related error inferred from response)' : '';
				return `  • ${f.path} (~${f.sizeMB} MB)${note}`;
			}).join('\n');
			const heuristicNote = heuristicCount > 0
				? `\n(${heuristicCount} file(s) above classified by error message keywords rather than a definitive rejection code — classification may be imprecise.)`
				: '';
			skippedWarning = [
				`${skippedFiles.length} file(s) skipped — GitHub API rejected, likely too large for the API:`,
				fileLines,
				heuristicNote,
				'',
				'To resolve, choose one:',
				'  1. Exclude permanently: add path(s) to .gitignore',
				`  2. Sync via git (desktop):`,
				`       cd <your-repo> && git checkout ${this.branch}`,
				`       git add <file> && git commit -m "sync large file" && git push`,
				'     FIT will detect the upload via SHA comparison and skip re-downloading if local content matches.',
				'     Make sure any other devices syncing the same vault are up-to-date with this FIT plugin version for best results.',
			].join('\n');
		}

		// If no changes needed (all files skipped/retriable or no-ops), return without committing
		if (treeNodes.length === 0) {
			return {
				changes: [],
				commitSha: parentCommitSha,
				treeSha: parentTreeSha,
				newState: currentState,
				...(skippedPathsList && { skippedPaths: skippedPathsList, skippedWarning }),
				...(retriableFiles.length > 0 && { rateLimitedPaths: retriableFiles.map(f => f.path) }),
			};
		}

		// Create tree, commit, and update ref
		const { treeSha: newTreeSha, userWarning } = await this.createTree(treeNodes, parentTreeSha);
		const newCommitSha = await this.createCommit(newTreeSha, parentCommitSha);
		// updateRef is not forced, so GitHub rejects it if another push landed after the read above.
		try {
			await this.updateRef(newCommitSha);
		} catch (error) {
			if (expected && this.isNonFastForward(error)) {
				throw this.remoteChangedError(parentCommitSha, null);
			}
			throw error;
		}

		// Build file operation records and construct new state from known changes
		const changes: FileChange[] = [];
		const newState: FileStates = { ...currentState };

		for (const node of treeNodes) {
			if (!node.path) continue;

			// All nodes should be blobs (type:"blob") from createTreeNodeFromContent
			// which only creates blob nodes for files
			let changeType: "ADDED" | "MODIFIED" | "REMOVED";
			if (node.sha === null) {
				// Deletion
				changeType = "REMOVED";
				delete newState[node.path];
			} else if (node.path in currentState) {
				// Modification - node.sha is BlobSha for blob nodes
				changeType = "MODIFIED";
				newState[node.path] = node.sha as BlobSha;
			} else {
				// Addition - node.sha is BlobSha for blob nodes
				changeType = "ADDED";
				newState[node.path] = node.sha as BlobSha;
			}

			changes.push({ path: node.path, type: changeType });
		}

		// Update cache to avoid redundant fetches later
		this.latestKnownCommitSha = newCommitSha;
		this.latestKnownState = newState;
		// Pushed nodes are regular files now (or gone)
		for (const { path } of changes) this.latestKnownSymlinkPaths.delete(path);

		return {
			changes,
			commitSha: newCommitSha,
			treeSha: newTreeSha,
			newState,
			userWarning,
			...(skippedPathsList && { skippedPaths: skippedPathsList, skippedWarning }),
			...(retriableFiles.length > 0 && { rateLimitedPaths: retriableFiles.map(f => f.path) }),
		};
	}

	async clear(): Promise<LocalStores | null> {
		const { commitSha, treeSha } = await this.getLatestCommitAndTreeSha();

		if (treeSha === EMPTY_TREE_SHA) return null;

		const newCommit = await this.createCommit(EMPTY_TREE_SHA, commitSha);
		await this.updateRef(newCommit);

		return {
			localShas: {},
			lastFetchedCommitSha: newCommit,
			lastFetchedRemoteShas: {},
		};
	}

	// ===== Metadata =====

	/**
	 * Check if path should be included in state tracking.
	 *
	 * RemoteGitHubVault can track all paths - no storage limitations.
	 * Always returns true since GitHub can store any file.
	 *
	 * Note: Sync policy filtering (e.g., excluding _fit/, .obsidian/) is handled
	 * by the caller (Fit), not by the vault.
	 */
	shouldTrackState(_path: string): boolean {
		return true;
	}

	/**
	 * Fetch tree from GitHub at the latest commit and return it with commit SHA.
	 * Implements IVault.readFromSource().
	 *
	 * Uses internal caching to avoid redundant API calls when remote hasn't changed.
	 * If the latest commit SHA matches the cached SHA, returns cached state immediately.
	 * Uses internal caching to avoid redundant API calls when remote hasn't changed.
	 * If the latest commit SHA matches the cached SHA, returns cached state immediately.
	 */
	async readFromSource(ignoreCache: boolean = false): Promise<VaultReadResult<"remote">> {
		const { commitSha, treeSha } = await this.getLatestCommitAndTreeSha();

		// Return cached state if remote hasn't changed
		if (!ignoreCache && commitSha === this.latestKnownCommitSha && this.latestKnownState !== null) {
			fitLogger.log(`... 📦 [RemoteVault] Using cached state (${commitSha.slice(0, 7)})`);
			return { state: { ...this.latestKnownState }, commitSha, treeSha };
		}

		// Fetch fresh state from GitHub
		if (ignoreCache || this.latestKnownCommitSha === null) {
			fitLogger.log(`... ⬇️ [RemoteVault] Fetching initial state from GitHub (${commitSha.slice(0, 7)})...`);
		} else {
			fitLogger.log(`... ⬇️ [RemoteVault] New commit detected (${commitSha.slice(0, 7)}), fetching tree...`);
		}
		// Monitor for slow GitHub API operations
		const { state: newState, symlinkPaths } = await withSlowOperationMonitoring(
			this.buildStateFromTree(treeSha),
			`Remote vault tree fetch from GitHub`,
			{ warnAfterMs: 10000 }
		);

		// Update cache
		this.latestKnownCommitSha = commitSha;
		this.latestKnownState = newState;
		this.latestKnownSymlinkPaths = symlinkPaths;

		if (symlinkPaths.size > 0) {
			const MAX_LISTED = 10;
			const listed = [...symlinkPaths].slice(0, MAX_LISTED);
			fitLogger.log(
				`⚠️ [RemoteVault] ${symlinkPaths.size} remote symlink(s) (mode 120000) are synced as regular files holding the link target path`,
				{ paths: listed, ...(symlinkPaths.size > MAX_LISTED && { omitted: symlinkPaths.size - MAX_LISTED }) }
			);
		}

		// Log completion with normalization diagnostics
		const normalizationInfo = detectNormalizationIssues(Object.keys(newState), 'remote (GitHub)');
		fitLogger.log(
			`... ☁️ [RemoteVault] Fetched ${Object.keys(newState).length} files`,
			normalizationInfo ? { nfdPaths: normalizationInfo.nfdCount } : undefined
		);

		return { state: { ...newState }, commitSha, treeSha };
	}

	/**
	 * Build FileStates from a tree SHA without reading commit metadata.
	 * Used after applyChanges() to construct state from the new tree.
	 *
	 * @param treeSha - Tree SHA to read
	 * @returns FileStates mapping paths to blob SHAs, plus the subset of those paths that are symlinks
	 */
	private async buildStateFromTree(treeSha: TreeSha): Promise<{ state: FileStates; symlinkPaths: Set<string> }> {
		// Check if this is the empty tree - skip getTree() call (would return 404)
		const remoteTree: TreeNode[] = treeSha === EMPTY_TREE_SHA
			? []
			: await this.getTree(treeSha);

		const state: FileStates = {};
		const symlinkPaths = new Set<string>();
		const failedPaths: Array<{path: string, error: unknown}> = [];

		for (const node of remoteTree) {
			// Only include blobs (files), skip trees (directories)
			if (node.type === "blob" && node.path && node.sha) {
				let path = node.path;
				try {
					if (Encryption.isEnabled()) {
						path = await Encryption.decryptPath(path);
					}
					// Refuse paths that would leave the vault before they reach any local write/delete (#461)
					if (!isSafeRemotePath(path)) throw new Error('Refusing remote path outside the vault');
					// TODO: Should this notice if there's a collision overwriting same path?
					state[path] = node.sha;
					if (node.mode === "120000") symlinkPaths.add(path);
				} catch (error) {
					if (error instanceof ReferenceError) throw error;
					failedPaths.push({ path: path, error });
					fitLogger.log(`❌ [RemoteVault] Failed to process file: ${path}`, error);
				}
			}
		}

		// If any files failed, throw a VaultError with details
		if (failedPaths.length > 0) {
			throw new VaultError(
				'network',
				`Failed to process ${failedPaths.length} file(s) from remote vault: ${failedPaths.map(f => f.path).join(', ')}`,
				{
					originalError: failedPaths[0].error,
					failedPaths: failedPaths.map(f => f.path),
					errors: failedPaths.map(f => ({ path: f.path, error: f.error }))
				}
			);
		}

		return { state, symlinkPaths };
	}

}
