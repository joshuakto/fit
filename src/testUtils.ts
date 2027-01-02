/**
 * Test utilities for FIT plugin tests
 */

import { vi } from 'vitest';
import { TFile } from 'obsidian';
import { TreeNode } from './remoteGitHubVault';
import { ApplyChangesOptions, ApplyChangesResult, IVault, VaultError, VaultReadResult } from './vault';
import { FileChange, FileStates } from "./util/changeTracking";
import { FileContent, Base64Content, PlainTextContent } from './util/contentEncoding';
import { FilePath, isUnderAnyPrefix } from './util/filePath';
import { BlobSha, CommitSha, computeGitBlobSha, computeSha1, TreeSha } from "./util/hashing";
import { LocalVault } from './localVault';
import { LocalPathRead, readLocalPath } from './util/readLocalPath';
import { fitLogger } from './logger';
import { FITATTRIBUTES_PATH } from '@/fitAttributes';

/**
 * Test stub for TFile that can be constructed with just a path.
 *
 * Note: Obsidian vault paths always use forward slashes, even on Windows.
 *
 * Usage:
 *   const file = StubTFile.ofPath('folder/note.md');
 *   // file.path = 'folder/note.md'
 *   // file.extension = 'md'
 *   // file.basename = 'note'
 *   // file.name = 'note.md'
 */
export class StubTFile extends TFile {
	/**
	 * Create a StubTFile from a file path.
	 * Automatically parses path to populate all TFile properties.
	 */
	static ofPath(filePath: string): TFile {
		const stub = Object.create(TFile.prototype);

		stub.path = filePath;

		const name = FilePath.getName(FilePath.create(filePath));
		stub.name = name;

		// Extract extension (everything after last dot)
		const lastDot = name.lastIndexOf('.');
		if (lastDot > 0) {
			stub.extension = name.substring(lastDot + 1);
			stub.basename = name.substring(0, lastDot);
		} else {
			stub.extension = '';
			stub.basename = name;
		}

		// Add default stat with size 0 (tests can override if needed)
		stub.stat = { size: 0, mtime: 0, ctime: 0 };

		return stub as TFile;
	}
}

/**
 * Fake Obsidian vault that simulates the real Obsidian behavior:
 * - vault index (getAbstractFileByPath) does NOT include hidden files
 * - adapter (filesystem) DOES include all files
 * - vault.create/modify/delete work only for indexed (non-hidden) files
 *
 * This is more realistic than simple mocks and can be used across test files.
 */
/** In-memory stand-in for Obsidian's `app.secretStorage`. */
export class FakeSecretStorage {
	/** Make the next `setSecret` calls throw, to simulate a store that rejects writes. */
	failWrites = false;

	constructor(private secrets: Record<string, string> = {}) {}

	getSecret(id: string): string | null {
		return this.secrets[id] ?? null;
	}

	setSecret(id: string, secret: string): void {
		if (this.failWrites) throw new Error('secret storage unavailable');
		this.secrets[id] = secret;
	}

	listSecrets(): string[] {
		return Object.keys(this.secrets);
	}
}

export class FakeObsidianVault {
	private filesOnDisk = new Map<string, ArrayBuffer>(); // path -> binary content
	private vaultIndex = new Set<string>(); // Paths in vault index (non-hidden)

	/** Every file on disk, indexed or hidden, as UTF-8 text (for whole-state test assertions). */
	getAllFilesAsRaw(): Record<string, string> {
		return Object.fromEntries([...this.filesOnDisk].map(
			([path, content]) => [path, new TextDecoder('utf-8', { fatal: true }).decode(content)]));
	}

	getAbstractFileByPath(path: string) {
		// Simulate: vault index never returns hidden files
		if (path.startsWith('.') || !this.vaultIndex.has(path)) return null;
		return StubTFile.ofPath(path);
	}

	adapter = {
		stat: async (path: string) => {
			if (this.filesOnDisk.has(path)) {
				return { type: 'file', size: this.filesOnDisk.get(path)!.byteLength, ctime: 0, mtime: 0 };
			}
			// Check if it's a folder (any file starts with "path/")
			for (const filePath of this.filesOnDisk.keys()) {
				if (filePath.startsWith(path + '/')) {
					return { type: 'folder', size: 0, ctime: 0, mtime: 0 };
				}
			}
			return null; // File/folder doesn't exist
		},
		mkdir: async (_path: string) => {
			// No-op for fake vault - folders are implicit
		},
		read: async (path: string) => {
			const content = this.filesOnDisk.get(path);
			if (!content) throw new Error('ENOENT: no such file');
			return new TextDecoder('utf-8', { fatal: true }).decode(content);
		},
		readBinary: async (path: string) => {
			const content = this.filesOnDisk.get(path);
			if (!content) throw new Error('ENOENT: no such file');
			return content;
		},
		write: async (path: string, data: string) => {
			this.filesOnDisk.set(path, new TextEncoder().encode(data).buffer);
		},
		writeBinary: async (path: string, data: ArrayBuffer) => {
			this.filesOnDisk.set(path, data);
		},
		remove: async (path: string) => {
			this.filesOnDisk.delete(path);
		}
	};

	/**
	 * Give the adapter a `list()` like Obsidian's: the direct children of a folder as full
	 * vault-relative paths ('/' is the root, as the hidden-path scan passes it). Files are stored
	 * flat here, so a folder's children are found by path prefix. Opt-in: tests written before it
	 * existed rely on the scan finding nothing.
	 */
	enableAdapterList(): this {
		(this.adapter as any).list = async (dir: string) => {
			const folder = dir.replace(/^\/+|\/+$/g, ''); // '/' and '' are the root
			const prefix = folder && folder + '/';
			const files: string[] = [];
			const folders = new Set<string>();
			for (const path of this.filesOnDisk.keys()) {
				if (!path.startsWith(prefix)) continue;
				const rest = path.slice(prefix.length);
				const slash = rest.indexOf('/');
				if (slash === -1) files.push(path);
				else folders.add(prefix + rest.slice(0, slash));
			}
			return { files, folders: [...folders] };
		};
		return this;
	}

	// Vault methods (work only for indexed files)
	readBinary = async (file: TFile) => {
		const content = this.filesOnDisk.get(file.path);
		if (!content) throw new Error('File not found');
		return content;
	};

	create = async (path: string, data: string) => {
		if (this.filesOnDisk.has(path)) throw new Error('File already exists.');
		this.filesOnDisk.set(path, new TextEncoder().encode(data).buffer);
		if (!path.startsWith('.')) this.vaultIndex.add(path);
	};

	createBinary = async (path: string, data: ArrayBuffer) => {
		if (this.filesOnDisk.has(path)) throw new Error('File already exists.');
		this.filesOnDisk.set(path, data);
		if (!path.startsWith('.')) this.vaultIndex.add(path);
	};

	modify = async (file: TFile, data: string) => {
		this.filesOnDisk.set(file.path, new TextEncoder().encode(data).buffer);
	};

	modifyBinary = async (file: TFile, data: ArrayBuffer) => {
		this.filesOnDisk.set(file.path, data);
	};

	delete = async (file: TFile) => {
		this.filesOnDisk.delete(file.path);
		this.vaultIndex.delete(file.path);
	};

	getFiles = () => Array.from(this.vaultIndex).map(path => {
		const content = this.filesOnDisk.get(path);
		return {
			path,
			stat: { size: content?.byteLength ?? 0, mtime: 0, ctime: 0 }
		} as TFile;
	});
	// Folders the index knows: every parent of an indexed file.
	getAllFolders = () => {
		const folders = new Set<string>();
		for (const filePath of this.vaultIndex) {
			const parts = filePath.split('/').slice(0, -1);
			for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join('/'));
		}
		return Array.from(folders).map(path => ({ path }));
	};
	createFolder = async () => {};
}

/**
 * Fake implementation of Octokit for testing RemoteGitHubVault.
 * Maintains internal state (refs, commits, trees, blobs) and responds to requests intelligently.
 *
 * Usage:
 *   const fake = new FakeOctokit("owner", "repo");
 *   fake.setupInitialState("commit123", "tree456", [
 *     { path: "file.md", type: "blob", mode: "100644", sha: "sha1" }
 *   ]);
 *   fake.addBlob("sha1", "file content");
 *
 *   // Now use fake.request() which will respond based on internal state
 *   const vault = new RemoteGitHubVault(fake as any, "owner", "repo", "main", ...);
 */
/**
 * Create an HTTP error with status code that wrapOctokitError will recognize
 */
function createHttpError(message: string, status: number): Error {
	const error: any = new Error(message);
	error.status = status;
	error.response = {}; // Simulate response object for wrapOctokitError
	return error;
}

export class FakeOctokit {
	private refs: Map<string, CommitSha> = new Map(); // ref name -> commit SHA
	private commits: Map<CommitSha, { tree: TreeSha; parents: CommitSha[]; message: string }> = new Map();
	private trees: Map<TreeSha, TreeNode[]> = new Map();
	private blobs: Map<BlobSha, string> = new Map(); // blob SHA -> content
	private blobEncodings: Map<BlobSha, string> = new Map(); // blob SHA -> encoding it was uploaded with
	private repoExists: boolean = true; // Simulate whether repository exists
	private errorSimulations: Map<string, Error> = new Map(); // route -> error to throw

	constructor(
		public owner: string,
		public repo: string,
		public branch: string = "main"
	) {}

	/**
	 * Set up initial repository state with a commit and tree.
	 */
	setupInitialState(commitSha: CommitSha, treeSha: TreeSha, tree: TreeNode[]): void {
		this.refs.set(`heads/${this.branch}`, commitSha);
		this.commits.set(commitSha, { tree: treeSha, parents: [], message: "Initial commit" });
		this.trees.set(treeSha, tree);
	}

	/**
	 * Set whether repository exists (for simulating 404 errors).
	 */
	setRepoExists(exists: boolean): void {
		this.repoExists = exists;
	}

	/**
	 * Simulate an error for a specific route.
	 * The next call to this route will throw the specified error.
	 */
	simulateError(route: string, error: Error): void {
		this.errorSimulations.set(route, error);
	}

	/**
	 * Simulate a persistent error for a specific route.
	 * Every call to this route will throw the specified error until clearError is called.
	 */
	simulatePersistentError(route: string, error: Error): void {
		this.errorSimulations.set(route, error);
		// Override request to keep the error in place (not consumed)
		this._persistentErrors.add(route);
	}

	clearError(route: string): void {
		this.errorSimulations.delete(route);
		this._persistentErrors.delete(route);
	}

	private _persistentErrors: Set<string> = new Set();

	private treesTruncated = false;

	/** Make tree responses report `truncated: true`, as GitHub does when a recursive tree is too large (otherwise `false`, as GitHub reports for every other tree). */
	truncateTrees(): void {
		this.treesTruncated = true;
	}

	/**
	 * Add a blob to the fake repository.
	 */
	addBlob(sha: BlobSha, content: string): void {
		this.blobs.set(sha, content);
	}

	/** A blob as the fake holds it: the content and the encoding it was uploaded with (GitHub's default is utf-8). */
	getBlob(sha: BlobSha): { content: string; encoding: string } | undefined {
		const content = this.blobs.get(sha);
		return content === undefined ? undefined : { content, encoding: this.blobEncodings.get(sha) ?? 'utf-8' };
	}

	/**
	 * Get the current tree for the branch.
	 */
	getCurrentTree(): TreeNode[] | undefined {
		const commitSha = this.refs.get(`heads/${this.branch}`);
		if (!commitSha) return undefined;

		const commit = this.commits.get(commitSha);
		if (!commit) return undefined;

		return this.trees.get(commit.tree);
	}

	/**
	 * Get the latest commit SHA for the branch.
	 */
	getLatestCommitSha(): CommitSha | undefined {
		return this.refs.get(`heads/${this.branch}`);
	}

	/**
	 * Octokit request method - routes requests to appropriate handlers.
	 */
	request = async (route: string, params?: any): Promise<{ data: any }> => {
		// Check for simulated errors first
		const simulatedError = this.errorSimulations.get(route);
		if (simulatedError) {
			if (!this._persistentErrors.has(route)) {
				this.errorSimulations.delete(route); // Clear after throwing once (non-persistent)
			}
			throw simulatedError;
		}

		// GET /repos/{owner}/{repo}
		if (route === "GET /repos/{owner}/{repo}") {
			if (!this.repoExists) {
				throw createHttpError(`Repository not found`, 404);
			}
			return { data: { name: this.repo, owner: { login: this.owner } } };
		}

		// GET /repos/{owner}/{repo}/git/ref/{ref}
		if (route === "GET /repos/{owner}/{repo}/git/ref/{ref}") {
			const refName = params.ref;
			const commitSha = this.refs.get(refName);
			if (!commitSha) {
				throw createHttpError(`Ref not found: ${refName}`, 404);
			}
			return { data: { object: { sha: commitSha } } };
		}

		// GET /repos/{owner}/{repo}/commits/{ref}
		if (route === "GET /repos/{owner}/{repo}/commits/{ref}") {
			const ref = params.ref;
			// Try to resolve ref as a branch name first, then as a commit SHA
			let commitSha = this.refs.get(`heads/${ref}`);
			if (!commitSha) {
				// Not a branch, try as a direct commit SHA
				commitSha = ref as CommitSha;
			}
			const commit = this.commits.get(commitSha);
			if (!commit) {
				throw createHttpError(`Commit not found: ${ref}`, 404);
			}
			return { data: { sha: commitSha, commit: { tree: { sha: commit.tree } } } };
		}

		// GET /repos/{owner}/{repo}/git/trees/{tree_sha}
		if (route === "GET /repos/{owner}/{repo}/git/trees/{tree_sha}") {
			const treeSha = params.tree_sha;
			const tree = this.trees.get(treeSha);
			if (!tree) {
				throw new Error(`Tree not found: ${treeSha}`);
			}
			return { data: { tree, truncated: this.treesTruncated } };
		}

		// GET /repos/{owner}/{repo}/git/blobs/{file_sha}
		if (route === "GET /repos/{owner}/{repo}/git/blobs/{file_sha}") {
			const blobSha = params.file_sha;
			const content = this.blobs.get(blobSha);
			if (!content) {
				throw new Error(`Blob not found: ${blobSha}`);
			}
			return { data: { content } };
		}

		// POST /repos/{owner}/{repo}/git/blobs
		if (route === "POST /repos/{owner}/{repo}/git/blobs") {
			// Create a simple hash from content for deterministic SHA generation
			const sha = this.hashContent(params.content) as BlobSha;
			this.blobs.set(sha, params.content);
			this.blobEncodings.set(sha, params.encoding ?? 'utf-8');
			return { data: { sha } };
		}

		// POST /repos/{owner}/{repo}/git/trees
		if (route === "POST /repos/{owner}/{repo}/git/trees") {
			const baseTreeSha = params.base_tree;
			const newNodes: TreeNode[] = params.tree;

			// Start with base tree or empty
			let resultTree: TreeNode[] = baseTreeSha ? [...(this.trees.get(baseTreeSha) || [])] : [];

			// Apply changes from new nodes
			for (const node of newNodes) {
				if (node.sha === null) {
					// Deletion: remove from tree
					resultTree = resultTree.filter(n => n.path !== node.path);
				} else {
					// Addition or modification: replace or add
					const existingIndex = resultTree.findIndex(n => n.path === node.path);
					if (existingIndex >= 0) {
						resultTree[existingIndex] = node;
					} else {
						resultTree.push(node);
					}
				}
			}

			const sha = this.hashContent(JSON.stringify(resultTree)) as TreeSha;
			this.trees.set(sha, resultTree);
			return { data: { sha } };
		}

		// POST /repos/{owner}/{repo}/git/commits
		if (route === "POST /repos/{owner}/{repo}/git/commits") {
			const { tree, parents, message } = params;
			const sha = this.hashContent(JSON.stringify({ tree, parents, message })) as CommitSha;
			this.commits.set(sha, { tree, parents, message });
			return { data: { sha } };
		}

		// PATCH /repos/{owner}/{repo}/git/refs/{ref}
		if (route === "PATCH /repos/{owner}/{repo}/git/refs/{ref}") {
			const refName = params.ref;
			const sha = params.sha;
			this.refs.set(refName, sha);
			return { data: { object: { sha } } };
		}

		throw new Error(`Unhandled request: ${route}`);
	};

	/**
	 * Simple hash function for generating deterministic SHAs from content.
	 * Public so tests can compute expected SHAs.
	 */
	hashContent(content: string): string {
		let hash = 0;
		for (let i = 0; i < content.length; i++) {
			const char = content.charCodeAt(i);
			hash = ((hash << 5) - hash) + char;
			hash = hash & hash; // Convert to 32-bit integer
		}
		return Math.abs(hash).toString(16).padStart(40, '0');
	}
}

/**
 * Scenarios where FakeLocalVault can be configured to fail.
 * Used for testing error handling.
 */
type FailureScenario = 'read' | 'stat' | 'write';

/** Operations FakeRemoteVault.setFailure can target; see its doc for what each matches. */
type RemoteFailureScenario = 'any' | 'readBlob';

/**
 * Fake implementation of IVault for local testing.
 * Simulates a local vault with in-memory file storage.
 */
export class FakeLocalVault implements IVault<"local"> {
	private files: Map<string, FileContent> = new Map();
	private failureScenarios: Map<FailureScenario, Error> = new Map();
	private statLog: string[] = []; // Track all stat operations for performance testing
	private mockWriteFile: ((path: string) => Promise<void>) | null = null; // Mock for writeFile operations
	private mockDeleteFile: ((path: string) => Promise<void>) | null = null; // Mock for deleteFile operations
	private syncHiddenFiles = false;
	private trackedHiddenPaths: string[] = [];
	private orphanedScanPrefixes: Set<string> = new Set();

	/**
	 * Simulates a folder this sync's scan pruned, without touching `files` — content stays
	 * on disk, only discovery is skipped (see docs/sync-logic.md § Scan-time pruning vs.
	 * the stored baseline). Replaces any previously set prefixes.
	 */
	setOrphanedScanPrefixes(prefixes: string[]): void {
		this.orphanedScanPrefixes = new Set(prefixes);
	}

	private unreadableFiles: Set<string> = new Set();

	private unreadableInScan = true;

	/**
	 * Simulates files that are on disk but fail to read, in the scan and in direct reads alike.
	 * With `inScan: false` only direct reads fail, for a file that is readable at the scan but not later.
	 */
	setUnreadableFiles(paths: string[], { inScan = true }: { inScan?: boolean } = {}): void {
		this.unreadableFiles = new Set(paths);
		this.unreadableInScan = inScan;
	}

	private failNextDirectReads = new Map<string, number>();

	/** The next direct read of `path` fails once (a transient error); the scan and later reads succeed. */
	failNextReadOf(path: string): void {
		this.failNextDirectReads.set(path, 1);
	}

	private unlistablePaths: string[] = [];

	/** Simulates paths the hidden-path scan failed to list this sync (reported, not hidden). */
	setUnlistablePaths(paths: string[]): void {
		this.unlistablePaths = paths;
	}

	// Mirrors LocalVault: ordinary (non-hidden) files come from Obsidian's index, so an
	// orphaned prefix only hides the hidden paths under it from the scan.
	private isUnderOrphanedPrefix(path: string): boolean {
		return FilePath.isHidden(FilePath.create(path)) && isUnderAnyPrefix(path, this.unscannedPrefixes());
	}

	// Like LocalVault, whose skipped paths (pruned and unlistable alike) are the unscanned prefixes.
	private unscannedPrefixes(): Set<string> {
		return new Set([...this.orphanedScanPrefixes, ...this.unlistablePaths]);
	}

	/**
	 * Mirrors LocalVault's syncHiddenFiles toggle exactly — a single global flag, not
	 * a per-path allowlist. Defaults to false, matching this fake's pre-existing
	 * behavior, so tests not calling this are unaffected.
	 */
	setSyncHiddenFiles(enabled: boolean): void {
		this.syncHiddenFiles = enabled;
	}

	/** Mirrors LocalVault.configure() — Fit calls this every sync. */
	configure(opts: { syncHiddenFiles?: boolean; trackedHiddenPaths?: string[]; baselinePaths?: Iterable<string> }): void {
		if (opts.syncHiddenFiles !== undefined) this.syncHiddenFiles = opts.syncHiddenFiles;
		if (opts.trackedHiddenPaths !== undefined) this.trackedHiddenPaths = opts.trackedHiddenPaths;
	}

	/**
	 * Configure the vault to fail on a specific operation.
	 * @param scenario - Which operation should fail ('read', 'stat', 'write')
	 * @param error - The error to throw when that operation is attempted
	 */
	seedFailureScenario(scenario: FailureScenario, error: Error): void {
		this.failureScenarios.set(scenario, error);
	}

	/**
	 * Clear a specific failure scenario or all failures if no scenario specified.
	 */
	clearFailure(scenario?: FailureScenario): void {
		if (scenario) {
			this.failureScenarios.delete(scenario);
		} else {
			this.failureScenarios.clear();
		}
	}

	/**
	 * Set a mock function to be called during writeFile operations.
	 * Allows test code to inject failures for specific paths.
	 * @param mockFn - Function called with path before writing. Should throw to simulate failure, or null to clear.
	 */
	setMockWriteFile(mockFn: ((path: string) => Promise<void>) | null): void {
		this.mockWriteFile = mockFn;
	}

	setMockDeleteFile(mockFn: ((path: string) => Promise<void>) | null): void {
		this.mockDeleteFile = mockFn;
	}

	/**
	 * Set file content directly (for test setup).
	 * Simulates Obsidian's storage behavior:
	 * - Text files: stored as plaintext (decodes base64 if needed)
	 * - Binary files: stored as base64 (detected via decoding failure or null bytes)
	 */
	setFile(path: string, content: string | PlainTextContent | FileContent): void {
		if (!(content instanceof FileContent)) {
			// Raw string, treat as plaintext
			this.files.set(path, FileContent.fromPlainText(content));
			return;
		}

		const raw = content.toRaw();
		if (raw.encoding === 'plaintext') {
			// Already plaintext, store as-is
			this.files.set(path, content);
			return;
		}

		// Base64 content - try to decode as text (simulates Obsidian's behavior)
		try {
			const decoded = content.toPlainText();
			// Check for null bytes (binary indicator)
			if (decoded.includes('\0')) {
				// Binary file, keep as base64
				this.files.set(path, content);
			} else {
				// Valid text, store as plaintext
				this.files.set(path, FileContent.fromPlainText(decoded));
			}
		} catch {
			// Decoding failed - binary file, keep as base64
			this.files.set(path, content);
		}
	}

	deleteFile(path: string): void {
		this.files.delete(path);
	}

	/** Mirrors LocalVault.getFileSizeBytes: size in bytes, or null if the path is not a file. */
	getFileSizeBytes(path: string): number | null {
		const content = this.files.get(path);
		return content ? content.toBytes().byteLength : null;
	}

	/**
	 * Get all files as raw PlainTextContent or Base64Content (for test assertions).
	 */
	getAllFilesAsRaw(): Record<string, Base64Content | PlainTextContent> {
		return Object.fromEntries([...this.files].map(
			([path, content]) => [path, content.toRaw().content]));
	}

	async readFromSource(): Promise<VaultReadResult<"local">> {
		const error = this.failureScenarios.get('read');
		if (error) {
			this.clearFailure('read');
			// Wrap in VaultError.filesystem to match real LocalVault behavior
			const message = error instanceof Error ? error.message : `Failed to read from source: ${String(error)}`;
			throw VaultError.filesystem(message, { originalError: error });
		}

		// Use Promise.allSettled to collect all file processing results
		const paths = Array.from(this.files.keys())
			.filter(path => this.shouldTrackState(path) && !this.isUnderOrphanedPrefix(path));
		const settledResults = await Promise.allSettled(
			paths.map(async (path) => {
				// Call mock if provided (allows test to inject failures)
				if (this.mockWriteFile) {
					await this.mockWriteFile(path);
				}

				if (this.unreadableInScan && this.unreadableFiles.has(path)) throw new Error(`EACCES: permission denied, ${path}`);
				const content = this.files.get(path)!;
				const sha = await LocalVault.fileSha1(path, content);
				return { path, sha };
			})
		);

		// Collect successful results and failures
		const state: FileStates = {};
		const unreadablePaths: Array<{ path: string; error: unknown }> = [];

		for (let i = 0; i < settledResults.length; i++) {
			const result = settledResults[i];
			const path = paths[i];

			if (result.status === 'fulfilled') {
				state[result.value.path] = result.value.sha;
			} else {
				fitLogger.log(`❌ [LocalVault] Failed to process file: ${path}`, result.reason);
				unreadablePaths.push({ path, error: result.reason });
			}
		}

		return {
			state,
			orphanedScanPrefixes: this.unscannedPrefixes(),
			unlistablePaths: [...this.unlistablePaths],
			ignoredTrackedPaths: [],
			unreadablePaths
		};
	}

	readPath(path: string): Promise<LocalPathRead> {
		return readLocalPath(this, path);
	}

	async readFileContent(path: string): Promise<FileContent> {
		const error = this.failureScenarios.get('read');
		if (error) {
			this.clearFailure('read');
			// Wrap in VaultError.filesystem to match real LocalVault behavior
			const message = error instanceof Error ? error.message : `Failed to read file content: ${String(error)}`;
			throw VaultError.filesystem(message, { originalError: error });
		}

		if (this.unreadableFiles.has(path)) throw new Error(`EACCES: permission denied, ${path}`);
		const failuresLeft = this.failNextDirectReads.get(path) ?? 0;
		if (failuresLeft > 0) {
			this.failNextDirectReads.set(path, failuresLeft - 1);
			throw new Error(`EIO: transient read error, ${path}`);
		}

		const content = this.files.get(path);
		if (content === undefined) {
			throw new Error(`File not found: ${path}`);
		}
		return content;
	}

	async statPaths(paths: string[]): Promise<Map<string, 'file' | 'folder' | null>> {
		// Track all stat operations (including duplicates) for performance testing
		this.statLog.push(...paths);

		// Check for seeded 'stat' failure scenario
		const statFailure = this.failureScenarios.get('stat');
		if (statFailure) {
			throw statFailure;
		}

		const stats = await Promise.all(
			paths.map(async (path) => {
				// Is it a file?
				if (this.files.has(path)) {
					return [path, 'file' as const] as const;
				}
				// Is it a folder? (any file starts with "path/")
				for (const filePath of this.files.keys()) {
					if (filePath.startsWith(path + '/')) {
						return [path, 'folder' as const] as const;
					}
				}
				return [path, null] as const;
			})
		);
		return new Map(stats);
	}

	/**
	 * Get the log of all stat operations performed (for performance testing).
	 */
	getStatLog(): string[] {
		return [...this.statLog];
	}

	/**
	 * Clear the stat log (useful between test phases).
	 */
	clearStatLog(): void {
		this.statLog = [];
	}

	/**
	 * Clear all files from the vault (useful for test setup).
	 */
	clear(): void {
		this.files.clear();
		this.statLog = [];
	}

	async applyChanges(
		filesToWrite: Array<{path: string, content: FileContent}>,
		filesToDelete: Array<string>,
		options?: { clashPaths?: Set<string> }
	): Promise<ApplyChangesResult<"local">> {
		const clashPaths = options?.clashPaths ?? new Set();
		const error = this.failureScenarios.get('write');
		if (error) {
			this.clearFailure('write');
			// Wrap in VaultError.filesystem to match real LocalVault behavior
			const message = error instanceof Error ? error.message : `Failed to apply changes: ${String(error)}`;
			throw VaultError.filesystem(message, { originalError: error });
		}

		// Use Promise.allSettled to match real LocalVault behavior
		const writeSettledResults = await Promise.allSettled(
			filesToWrite.map(async (file) => {
				// If path is in clashPaths, write to _fit/ subdirectory (like real LocalVault)
				const writePath = clashPaths.has(file.path) ? `_fit/${file.path}` : file.path;

				// Call mock if provided (allows test to inject failures)
				if (this.mockWriteFile) {
					await this.mockWriteFile(writePath);
				}

				// Simulate file/folder conflicts that occur in real filesystems:
				// 1. Can't create file "foo" if folder "foo/" exists (has files like "foo/bar")
				// 2. Can't create file "foo/bar" if file "foo" exists (would need folder "foo/")

				const existingPaths = Array.from(this.files.keys());

				// Check #1: File path conflicts with existing folder
				if (existingPaths.some(p => p.startsWith(writePath + '/'))) {
					throw VaultError.filesystem(
						`Cannot create file "${writePath}" - a folder with this name already exists`
					);
				}

				// Check #2: Parent folder path conflicts with existing file
				const parentFolder = writePath.includes('/') ? writePath.substring(0, writePath.lastIndexOf('/')) : null;
				if (parentFolder && this.files.has(parentFolder)) {
					throw VaultError.filesystem(
						`Cannot create folder "${parentFolder}" for file "${writePath}" - a file with this name already exists`
					);
				}

				const existed = this.files.has(writePath);
				this.setFile(writePath, file.content);
				const changeType: 'MODIFIED' | 'ADDED' = existed ? 'MODIFIED' : 'ADDED';
				// Return FileChange with write path (matches real LocalVault)
				return { path: writePath, type: changeType };
			})
		);

		// Collect successful writes and failures
		const writeResults: FileChange[] = [];
		const writeFailures: Array<{path: string; error: unknown}> = [];

		for (let i = 0; i < writeSettledResults.length; i++) {
			const result = writeSettledResults[i];
			const {path} = filesToWrite[i];

			if (result.status === 'fulfilled') {
				writeResults.push(result.value);
			} else {
				writeFailures.push({ path, error: result.reason });
			}
		}

		// Process deletions
		const deletionSettledResults = await Promise.allSettled(
			filesToDelete.map(async (path) => {
				if (this.mockDeleteFile) {
					await this.mockDeleteFile(path);
				}
				const existed = this.files.has(path);
				if (existed) {
					this.files.delete(path);
				}
				return existed ? { path, type: 'REMOVED' as const } : null;
			})
		);

		const deletionResults: FileChange[] = [];
		const deleteFailures: Array<{path: string; error: unknown}> = [];
		for (let i = 0; i < deletionSettledResults.length; i++) {
			const result = deletionSettledResults[i];
			if (result.status === 'fulfilled') {
				if (result.value !== null) deletionResults.push(result.value);
			} else {
				deleteFailures.push({ path: filesToDelete[i], error: result.reason });
			}
		}

		const failedPaths = [...writeFailures, ...deleteFailures].map(f => f.path);
		const succeededWrites = filesToWrite.filter(f => !failedPaths.includes(f.path));

		const changes = [...writeResults, ...deletionResults];

		// Start computing SHAs for written files asynchronously (for later retrieval)
		// Only for trackable files that will appear in future scans
		const newBaselineStates = this.computeWrittenFileShas(succeededWrites, clashPaths);

		return {
			changes,
			newBaselineStates,
			...(failedPaths.length > 0 && { failedPaths })
		};
	}

	/**
	 * Compute SHAs for files that were just written.
	 * Mirrors LocalVault behavior: computes for direct writes + untracked clashes to enable baseline tracking (#169).
	 * Tracked clash files self-heal via local scan, so SHAs are not computed for them.
	 * Uses pathForSha to compute SHA for original path when file written as clash.
	 */
	private async computeWrittenFileShas(
		filesToWrite: Array<{path: string, content: FileContent}>,
		clashPaths: Set<string>
	): Promise<FileStates> {
		const shaPromises = filesToWrite
			.map(async ({path, content}) => {
				const writePath = clashPaths.has(path) ? `_fit/${path}` : path;
				const shaPath = clashPaths.has(path) ? path : undefined;
				const pathForSha = shaPath ?? writePath;

				// Only compute SHA for:
				// 1. Direct writes (shaPath === undefined), OR
				// 2. Untracked clash files (shaPath defined AND !shouldTrackState)
				// Tracked clash files self-heal via local scan, so skip SHA computation
				if (shaPath === undefined || !this.shouldTrackState(pathForSha)) {
					const sha = await LocalVault.fileSha1(pathForSha, content);
					return [path, sha] as const;
				}
				return null;
			});

		const results = await Promise.all(shaPromises);
		return Object.fromEntries(results.filter((r): r is [string, BlobSha] => r !== null));
	}

	shouldTrackState(path: string): boolean {
		// Mirrors real LocalVault: hidden paths are excluded when syncHiddenFiles is off,
		// except .fitattributes.json (always tracked) and explicitly tracked .obsidian/ paths.
		if (!this.syncHiddenFiles) {
			if (path === FITATTRIBUTES_PATH) return true;
			const parts = path.split('/');
			if (parts.some(part => part.startsWith('.'))) {
				return this.trackedHiddenPaths.includes(path);
			}
		}
		return true;
	}
}

/**
 * Fake implementation of IVault for remote testing.
 * Simulates a remote vault (like GitHub) with in-memory file storage and commit tracking.
 */
export class FakeRemoteVault implements IVault<"remote"> {
	private files: Map<string, FileContent> = new Map();
	private blobShas: Map<BlobSha, Base64Content> = new Map(); // blob SHA -> content
	private commitSha: CommitSha = 'initial-commit' as CommitSha;
	private failures: Map<RemoteFailureScenario, { error: Error, persistent: boolean }> = new Map();
	private _skippedPaths: Set<string> = new Set(); // Paths that return 422 on next applyChanges
	private _rateLimitedPaths: Set<string> = new Set(); // Paths returned as rateLimitedPaths on next applyChanges
	/** Runs once, at the start of the next applyChanges: lands a concurrent write from "another device" mid-sync. */
	onceBeforeApplyChanges?: () => Promise<void>;
	private owner: string;
	private repo: string;
	private branch: string;

	constructor(owner: string, repo: string, branch: string) {
		this.owner = owner;
		this.repo = repo;
		this.branch = branch;
	}

	/**
	 * Make the next matching operation throw `error`, once (or every time until cleared, with
	 * `persistent`). `'any'` (default) matches readFromSource, readFileContent or applyChanges;
	 * `'readBlob'` matches only readFileBlobBySha, so a sync can get past its tree read first.
	 */
	setFailure(error: Error, scenario: RemoteFailureScenario = 'any', options: { persistent?: boolean } = {}): void {
		this.failures.set(scenario, { error, persistent: options.persistent ?? false });
	}

	/**
	 * Clear a pending failure, or all of them if no scenario is given.
	 */
	clearFailure(scenario?: RemoteFailureScenario): void {
		if (scenario) {
			this.failures.delete(scenario);
		} else {
			this.failures.clear();
		}
	}

	/** Throws the pending failure for `scenario`, if any, clearing it unless it is persistent. */
	private throwPendingFailure(scenario: RemoteFailureScenario): void {
		const failure = this.failures.get(scenario);
		if (!failure) return;
		if (!failure.persistent) this.failures.delete(scenario);
		throw failure.error;
	}

	/**
	 * Configure paths that should be skipped on the next applyChanges call (simulates 422).
	 * The skipped paths are included in the result's skippedPaths array instead of being written.
	 */
	setSkippedPaths(paths: string[]): void {
		this._skippedPaths = new Set(paths);
	}

	/**
	 * Configure paths to be returned as rateLimitedPaths on the next applyChanges call.
	 * Simulates a transient rejection (e.g. rate limit) where the file should be retried next sync.
	 */
	setRateLimitedPaths(paths: string[]): void {
		this._rateLimitedPaths = new Set(paths);
	}

	/**
	 * Clear all files from the vault (useful for test setup).
	 */
	clear(): void {
		this.files.clear();
		this.blobShas.clear();
		// Don't reset commitSha - it auto-increments
	}

	/**
	 * Set file content directly (for test setup).
	 */
	async setFile(path: string, content: string | FileContent): Promise<void> {
		let fileContent;
		if (content instanceof FileContent) {
			fileContent = content;
		} else {
			fileContent = FileContent.fromPlainText(content);
		}
		this.files.set(path, fileContent);
		// Store blob SHA -> content mapping for readFileContent.
		// Canonical git blob SHA (matches GitHub's actual blob SHAs) so tests exercise the same
		// local/remote SHA comparability that production relies on (e.g. SHA parity fast paths).
		const sha = await computeGitBlobSha(fileContent.toBytes());
		this.blobShas.set(sha, fileContent.toBase64());
	}

	/**
	 * Get file content directly (for test assertions).
	 */
	getFile(path: string): string | undefined {
		return this.files.get(path)?.toPlainText();
	}

	/**
	 * Get all files as raw PlainTextContent or Base64Content (for test assertions).
	 */
	getAllFilesAsRaw(): Record<string, Base64Content | PlainTextContent> {
		return Object.fromEntries([...this.files].map(
			([path, content]) => [path, content.toRaw().content]));
	}

	/**
	 * Simulate another device's push: write the file and move the branch to a new commit.
	 */
	async pushFromOtherDevice(path: string, content: string): Promise<void> {
		await this.setFile(path, content);
		this.commitSha = `other-device-${path}-${content.length}` as CommitSha;
	}

	/**
	 * Get current commit SHA (for test assertions).
	 */
	getCommitSha(): CommitSha {
		return this.commitSha;
	}

	/**
	 * Get owner (returns value from constructor).
	 */
	getOwner(): string {
		return this.owner;
	}

	/**
	 * Get repo (returns value from constructor).
	 */
	getRepo(): string {
		return this.repo;
	}

	/**
	 * Get branch (returns value from constructor).
	 */
	getBranch(): string {
		return this.branch;
	}

	/**
	 * Build FileStates from current files in the fake vault.
	 * Computes SHAs consistently for both readFromSource and buildStateFromTree.
	 *
	 * @param storeBlobShaMapping - If true, stores blob SHA -> content mapping for readFileContent
	 * @returns FileStates mapping paths to blob SHAs
	 */
	private async buildCurrentState(storeBlobShaMapping: boolean): Promise<FileStates> {
		const state: FileStates = {};
		for (const [path, content] of this.files.entries()) {
			if (this.shouldTrackState(path)) {
				const base64Content = content.toBase64();
				const sha = await computeGitBlobSha(content.toBytes());
				state[path] = sha;
				// Store blob SHA -> content mapping for readFileContent if requested
				if (storeBlobShaMapping) {
					this.blobShas.set(sha, base64Content);
				}
			}
		}
		return state;
	}

	async readFromSource(): Promise<VaultReadResult<"remote">> {
		this.throwPendingFailure('any');

		const state = await this.buildCurrentState(true);
		// Mock tree SHA - not accurate but sufficient for testing
		const treeSha = `tree-${this.commitSha}` as TreeSha;
		return { state, commitSha: this.commitSha, treeSha };
	}

	async readFileContent(path: string): Promise<FileContent> {
		this.throwPendingFailure('any');

		const content = this.files.get(path);
		if (content === undefined) {
			throw new Error(`File not found: ${path}`);
		}
		// Convert to base64 to match GitHub API behavior.
		return FileContent.fromBase64(content.toBase64());
	}

	async readFileBlobBySha(sha: BlobSha): Promise<FileContent> {
		this.throwPendingFailure('readBlob');
		const base64 = this.blobShas.get(sha);
		if (base64 === undefined) {
			throw new Error(`Blob SHA not found: ${sha}`);
		}
		return FileContent.fromBase64(base64);
	}

	async applyChanges(
		filesToWrite: Array<{path: string, content: FileContent}>,
		filesToDelete: Array<string>,
		options?: ApplyChangesOptions
	): Promise<ApplyChangesResult<"remote">> {
		this.throwPendingFailure('any');
		const beforeApply = this.onceBeforeApplyChanges;
		this.onceBeforeApplyChanges = undefined;
		await beforeApply?.();

		// Mirrors RemoteGitHubVault: refuse to build on a commit the caller never read.
		const expected = options?.expectedParentCommitSha;
		const hasChanges = filesToWrite.length > 0 || filesToDelete.length > 0;
		if (expected && hasChanges && expected !== this.commitSha) {
			throw VaultError.remoteChanged('Another device pushed while this sync was running');
		}

		const changes: FileChange[] = [];
		const skippedPaths: string[] = [];
		const rateLimitedPaths: string[] = [];

		for (const file of filesToWrite) {
			if (this._skippedPaths.has(file.path)) {
				skippedPaths.push(file.path);
				continue; // Simulate 422 skip
			}
			if (this._rateLimitedPaths.has(file.path)) {
				rateLimitedPaths.push(file.path);
				continue; // Simulate transient rejection
			}
			const existed = this.files.has(file.path);
			this.setFile(file.path, file.content);
			changes.push({ path: file.path, type: existed ? 'MODIFIED' : 'ADDED' });
		}
		this._skippedPaths.clear(); // Consume after one applyChanges call
		this._rateLimitedPaths.clear();

		for (const path of filesToDelete) {
			if (this.files.has(path)) {
				this.files.delete(path);
				changes.push({ path, type: 'REMOVED' });
			}
		}

		// Update commit SHA to simulate a new commit
		// Compute stable hash from sorted file paths and their base64 content
		this.commitSha = await computeSha1(
			Array.from(this.files.entries())
				.map(([path, content]) => `${path}:${content.toBase64()}`)
				.join('\n')
		) as CommitSha;

		// Compute tree SHA from file list (simulates GitHub tree object)
		const treeSha = await computeSha1(
			Array.from(this.files.keys()).sort().join('\n')
		) as TreeSha;

		// Build new state from current files (consistent with real vault)
		// In tests, tree SHA doesn't matter - just return current state
		// This mimics RemoteGitHubVault.buildStateFromTree behavior
		const newState = await this.buildCurrentState(false);

		const skippedWarning = skippedPaths.length > 0
			? `${skippedPaths.length} file(s) skipped — GitHub API rejected (possibly too large):\n  • ${skippedPaths.join('\n  • ')}\n\nTo resolve, choose one:\n  1. Exclude permanently: add path(s) to .gitignore\n  2. Sync via git (desktop):\n       git push\n     Note: FIT may still be unable to download the file — option 1 is safer.`
			: undefined;

		return {
			changes: changes,
			commitSha: this.commitSha,
			treeSha,
			newState,
			...(skippedPaths.length > 0 && { skippedPaths, skippedWarning }),
			...(rateLimitedPaths.length > 0 && { rateLimitedPaths }),
		};
	}

	shouldTrackState(_path: string): boolean {
		// No filtering for remote vault
		return true;
	}
}

/**
 * Records every call to the instrumented test doubles (GitHub requests and local vault
 * filesystem calls) so a test can report operation counts and how they are sequenced.
 *
 * Each call takes a fixed virtual latency, so calls that overlap in time really were issued
 * together and the elapsed time is the critical path of the sync. This needs vitest fake timers
 * for `setTimeout` and `Date` (see `settleWithVirtualTime`); without them it waits in real time.
 */
export class OpRecorder {
	private ops: { kind: string; start: number; end: number }[] = [];

	/** Run `fn` as an operation of `kind`, taking `latencyMs` of (virtual) time to complete. */
	async record<T>(kind: string, latencyMs: number, fn: () => Promise<T> | T): Promise<T> {
		const op = { kind, start: Date.now(), end: -1 };
		this.ops.push(op);
		try {
			const result = await fn();
			await new Promise(resolve => setTimeout(resolve, latencyMs));
			return result;
		} finally {
			op.end = Date.now();
		}
	}

	/** Forget everything recorded so far, to measure only what follows. */
	reset(): void {
		this.ops = [];
	}

	/** Number of calls per kind, sorted by kind. */
	counts(): Record<string, number> {
		const counts: Record<string, number> = {};
		for (const { kind } of this.ops) counts[kind] = (counts[kind] ?? 0) + 1;
		return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
	}

	/**
	 * Calls in start order with consecutive same-kind calls merged into one phase, e.g.
	 * `GET git/blobs ×100 (peak 100 in flight)`. A phase that never overlaps itself omits the peak.
	 * Calls that start at the same instant are listed in the order they were issued.
	 */
	phases(): string[] {
		const ordered = [...this.ops].sort((a, b) => a.start - b.start);
		const runs: { kind: string; ops: typeof ordered }[] = [];
		for (const op of ordered) {
			const last = runs[runs.length - 1];
			if (last?.kind === op.kind) last.ops.push(op);
			else runs.push({ kind: op.kind, ops: [op] });
		}
		return runs.map(({ kind, ops }) => {
			if (ops.length === 1) return kind;
			const peak = peakOverlap(ops);
			return `${kind} ×${ops.length}` + (peak > 1 ? ` (peak ${peak} in flight)` : '');
		});
	}

	/** Time from the first call starting to the last one ending: the critical path. */
	elapsedMs(): number {
		if (this.ops.length === 0) return 0;
		return Math.max(...this.ops.map(op => op.end)) - Math.min(...this.ops.map(op => op.start));
	}

	/** Counts, critical path and phases, as plain text for a snapshot. */
	report(): string {
		const counts = Object.entries(this.counts()).map(([kind, n]) => `${kind}: ${n}`);
		return [...counts, '', `critical path: ${this.elapsedMs()} ms`, '', 'phases:', ...this.phases().map((phase, i) => `${i + 1}. ${phase}`), ''].join('\n');
	}
}

function peakOverlap(ops: { start: number; end: number }[]): number {
	const edges = ops
		.flatMap(op => [{ at: op.start, delta: 1 }, { at: op.end, delta: -1 }])
		// A call starting the instant another ends did not overlap it: process ends first.
		.sort((a, b) => a.at - b.at || a.delta - b.delta);
	let current = 0;
	let peak = 0;
	for (const { delta } of edges) {
		current += delta;
		peak = Math.max(peak, current);
	}
	return peak;
}

/** Virtual latency of one GitHub request and one local vault call; only the ratio matters. */
const REMOTE_LATENCY_MS = 100;
const LOCAL_LATENCY_MS = 20;

/**
 * Route every `FakeOctokit.request` and `FakeObsidianVault` filesystem call through `recorder`.
 * Mutates the doubles in place; call before handing them to the code under test.
 */
export function instrumentOps(recorder: OpRecorder, octokit: FakeOctokit, vault: FakeObsidianVault): void {
	const request = octokit.request;
	octokit.request = (route, params) =>
		recorder.record(route.replace('/repos/{owner}/{repo}/', ''), REMOTE_LATENCY_MS, () => request(route, params));

	const adapter = vault.adapter as Record<string, (...args: any[]) => Promise<unknown>>;
	for (const name of ['stat', 'read', 'readBinary', 'write', 'writeBinary', 'remove', 'list']) {
		const original = adapter[name];
		adapter[name] = (...args) => recorder.record(`fs.${name}`, LOCAL_LATENCY_MS, () => original(...args));
	}
	for (const name of ['readBinary', 'create', 'createBinary', 'modify', 'modifyBinary', 'delete'] as const) {
		const original = vault[name] as (...args: any[]) => Promise<unknown>;
		(vault as any)[name] = (...args: unknown[]) => recorder.record(`vault.${name}`, LOCAL_LATENCY_MS, () => original(...args));
	}
}

/**
 * Await `promise` while advancing vitest fake timers (which must fake `setTimeout` and `Date`) so
 * that `OpRecorder` latencies elapse in virtual time. The code under test must not wait on real
 * async work (threads, I/O), which this cannot see; the clock would move on without it.
 */
export async function settleWithVirtualTime<T>(promise: Promise<T>): Promise<T> {
	let settled = false;
	const done = promise.finally(() => { settled = true; });
	// Bounded so a hang fails the test instead of spinning.
	for (let i = 0; !settled && i < 100_000; i++) {
		await vi.advanceTimersToNextTimerAsync();
	}
	return done;
}
