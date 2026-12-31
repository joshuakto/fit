/**
 * Tests for RemoteGitHubVault
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RemoteGitHubVault, TreeNode } from "./remoteGitHubVault";
import { BlobSha, CommitSha, EMPTY_TREE_SHA, TreeSha } from "./util/hashing";
import { FakeOctokit } from "./testUtils";
import { __getLastOctokitOptions, __setMockOctokitInstance } from "./__mocks__/@octokit/core";
import { FileContent } from "./util/contentEncoding";
import { fitLogger } from "./logger";
import { init as initEncryption } from "./encryption";
import * as Encryption from "./encryption";

const COMMIT123_SHA = "commit123" as CommitSha;
const COMMIT456_SHA = "commit456" as CommitSha;
const PARENTCOMMIT123_SHA = "parent123" as CommitSha;
const TREE456_SHA = "tree456" as TreeSha;
const BLOB123_SHA = "sha123" as BlobSha;
const BLOB1_SHA = "sha1" as BlobSha;
const BLOB2_SHA = "sha2" as BlobSha;
const BLOB3_SHA = "sha3" as BlobSha;

describe("RemoteGitHubVault", () => {
	let fakeOctokit: FakeOctokit;
	let vault: RemoteGitHubVault;

	beforeEach(() => {
		// Suppress logging to reduce test noise
		vi.spyOn(fitLogger, 'log').mockImplementation(() => {});
		initEncryption({ settings: { encryptionPassword: '' } } as any);

		fakeOctokit = new FakeOctokit("testowner", "testrepo", "main");
		__setMockOctokitInstance(fakeOctokit);

		vault = new RemoteGitHubVault(
			"fake-pat-token",
			"testowner",
			"testrepo",
			"main",
			"test-device",
			"github.com"
		);
	});

	afterEach(() => {
		Encryption.clearCache();
		__setMockOctokitInstance(null);
		vi.restoreAllMocks();
	});

	describe("Client Configuration", () => {
		it("should target the instance API when a GitHub Enterprise Server host is configured", () => {
			new RemoteGitHubVault("fake-pat-token", "testowner", "testrepo", "main", "test-device", "github.example.com");

			expect(__getLastOctokitOptions()?.baseUrl).toBe("https://github.example.com/api/v3");
		});
	});

	describe("Read Operations", () => {
		describe("readFromSource", () => {
			it("should fetch and update state from non-empty tree", async () => {
				const mockTree: TreeNode[] = [
					{ path: "file1.md", type: "blob", mode: "100644", sha: BLOB1_SHA },
					{ path: "dir", type: "tree", mode: "040000", sha: TREE456_SHA },
					{ path: "file2.txt", type: "blob", mode: "100644", sha: BLOB3_SHA }
				];

				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, mockTree);

				const result = await vault.readFromSource();

				expect(result).toEqual({
					state: {
						"file1.md": BLOB1_SHA,
						"file2.txt": BLOB3_SHA
						// Note: directory is excluded
					},
					commitSha: COMMIT123_SHA,
					treeSha: TREE456_SHA
				});
			});

			it("should handle empty tree", async () => {
				fakeOctokit.setupInitialState(COMMIT123_SHA, EMPTY_TREE_SHA, []);
				// GitHub weirdly returns a 404 error when fetching tree for empty tree SHA.
				// Simulated error is actually skipped and unused if there's no bug.
				const notFoundError: any = new Error("Not found");
				notFoundError.status = 404;
				fakeOctokit.simulateError("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", notFoundError);

				const result = await vault.readFromSource();

				expect(result).toEqual({
					state: {},
					commitSha: COMMIT123_SHA,
					treeSha: EMPTY_TREE_SHA
				});
			});

			it("given a recursive tree GitHub cut off as too large, should fail instead of reading the missing files as remote deletions", async () => {
				// GitHub caps a recursive tree at about 100,000 entries or 7 MB and sets `truncated`.
				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, [
					{ path: "file1.md", type: "blob", mode: "100644", sha: BLOB1_SHA }
				]);
				fakeOctokit.truncateTrees();

				const error = await vault.readFromSource().catch((e: unknown) => e);

				expect(error).toEqual(expect.objectContaining({ name: 'VaultError', type: 'remote_too_large' }));
			});

			it("should return all paths without filtering", async () => {
				const mockTree: TreeNode[] = [
					{ path: "file1.md", type: "blob", mode: "100644", sha: BLOB1_SHA },
					{ path: "_fit/file2.md", type: "blob", mode: "100644", sha: BLOB2_SHA },
					{ path: "file3.md", type: "blob", mode: "100644", sha: BLOB3_SHA }
				];

				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, mockTree);

				const { state } = await vault.readFromSource();

				// RemoteGitHubVault returns all paths - caller is responsible for filtering
				expect(state).toEqual({
					"file1.md": BLOB1_SHA,
					"_fit/file2.md": BLOB2_SHA,
					"file3.md": BLOB3_SHA
				});
			});

			it("given a tree with a symlink entry (mode 120000), should not report it as an ordinary file (BUG: returned as a plain path with its sha)", async () => {
				// Asserts today's (buggy) behavior for the scenario matrix row "symlink on remote".
				// The state keeps only path -> sha, so a symlink is indistinguishable from a file
				// and callers pull it as a regular file holding the target text. When symlinks are
				// handled, replace this expectation with the intended one.
				const mockTree: TreeNode[] = [
					{ path: "file1.md", type: "blob", mode: "100644", sha: BLOB1_SHA },
					{ path: "link.md", type: "blob", mode: "120000", sha: BLOB2_SHA }
				];
				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, mockTree);

				const { state } = await vault.readFromSource();

				expect(state).toEqual({
					"file1.md": BLOB1_SHA,
					"link.md": BLOB2_SHA
				});
			});

			it("given a tree with a symlink entry (mode 120000), should log that it is synced as a regular file", async () => {
				const logSpy = vi.spyOn(fitLogger, 'log').mockImplementation(() => {});
				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, [
					{ path: "file1.md", type: "blob", mode: "100644", sha: BLOB1_SHA },
					{ path: "link.md", type: "blob", mode: "120000", sha: BLOB2_SHA }
				]);

				await vault.readFromSource();

				expect(logSpy).toHaveBeenCalledWith(
					expect.stringContaining('1 remote symlink(s) (mode 120000) are synced as regular files'),
					{ paths: ["link.md"] }
				);
			});

			it.each([
				["a .. segment that climbs out of the vault", "../../outside.md"],
				["an absolute path", "/etc/outside.md"],
			])("given an encrypted tree entry that decrypts to %s, should refuse it before it reaches the local vault (#461)", async (_label, plaintextPath) => {
				initEncryption({ settings: { encryptionPassword: 'shared-password' } } as any);
				// Whoever holds the password can push any plaintext; GitHub only sees base64url segments
				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, [
					{ path: await Encryption.encryptPath("safe.md"), type: "blob", mode: "100644", sha: BLOB1_SHA },
					{ path: await Encryption.encryptPath(plaintextPath), type: "blob", mode: "100644", sha: BLOB2_SHA },
				]);

				const read = vault.readFromSource();

				await expect(read).rejects.toEqual(expect.objectContaining({
					name: 'VaultError',
					details: expect.objectContaining({
						// Only the unsafe entry fails; the whole read is refused so nothing is written or deleted
						failedPaths: [plaintextPath],
					}),
				}));
			});

			it("should not wrap missing-global errors as network errors", async () => {
				// Simulates a mobile runtime where an assumed global (e.g. Buffer, TextEncoder)
				// is missing — the resulting ReferenceError should propagate as-is rather than
				// being swallowed and misreported as a network failure.
				const mockTree: TreeNode[] = [
					{ path: "file1.md", type: "blob", mode: "100644", sha: BLOB1_SHA }
				];
				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, mockTree);
				vi.spyOn(Encryption, 'isEnabled').mockImplementation(() => {
					throw new ReferenceError('Encryption is not defined');
				});

				await expect(vault.readFromSource()).rejects.toBeInstanceOf(ReferenceError);
			});

			it("should propagate errors from getCommitTreeSha", async () => {
				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, []);

				// Simulate 401 auth error
				const authError: any = new Error("Bad credentials");
				authError.status = 401;
				fakeOctokit.simulateError("GET /repos/{owner}/{repo}/commits/{ref}", authError);

				await expect(vault.readFromSource()).rejects.toThrow("Bad credentials");
			});
		});

		describe("readFileContent", () => {
			it("should fetch blob content by path", async () => {
				// Setup: readFromSource() to populate cache
				const mockTree: TreeNode[] = [
					{ path: "test.md", mode: "100644", type: "blob", sha: BLOB123_SHA }
				];
				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, mockTree);
				fakeOctokit.addBlob(BLOB123_SHA, "base64content");

				// Populate cache
				await vault.readFromSource();

				// Read file content by path
				const content = await vault.readFileContent("test.md");

				expect(content).toEqual(FileContent.fromBase64("base64content"));
			});

			it("given a symlink entry (mode 120000), should log that its content is the link target", async () => {
				const logSpy = vi.spyOn(fitLogger, 'log').mockImplementation(() => {});
				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, [
					{ path: "link.md", mode: "120000", type: "blob", sha: BLOB123_SHA }
				]);
				fakeOctokit.addBlob(BLOB123_SHA, "base64content");
				await vault.readFromSource();

				await vault.readFileContent("link.md");

				expect(logSpy).toHaveBeenCalledWith(
					expect.stringContaining("Reading remote symlink 'link.md' as a regular file")
				);
			});

			it("should return content only from last FETCHED readFromSource", async () => {
				// Setup: Initial state with file1
				const mockTree1: TreeNode[] = [
					{ path: "file1.md", mode: "100644", type: "blob", sha: BLOB1_SHA }
				];
				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, mockTree1);
				fakeOctokit.addBlob(BLOB1_SHA, "content1");

				// First fetch - populates cache
				await vault.readFromSource();

				// Verify we can read file1
				const content1 = await vault.readFileContent("file1.md");
				expect(content1).toEqual(FileContent.fromBase64("content1"));

				// Simulate remote change - add file2
				const mockTree2: TreeNode[] = [
					{ path: "file1.md", mode: "100644", type: "blob", sha: BLOB1_SHA },
					{ path: "file2.md", mode: "100644", type: "blob", sha: BLOB2_SHA }
				];
				fakeOctokit.setupInitialState(COMMIT456_SHA, "tree789" as TreeSha, mockTree2);
				fakeOctokit.addBlob(BLOB2_SHA, "content2");

				// WITHOUT calling readFromSource(), try to read file2
				// Should fail because cache only has file1
				await expect(vault.readFileContent("file2.md")).rejects.toThrow(
					"File 'file2.md' does not exist in remote repository"
				);

				// After fetching, file2 should be available
				await vault.readFromSource();
				const content2 = await vault.readFileContent("file2.md");
				expect(content2).toEqual(FileContent.fromBase64("content2"));
			});

			it("should give a clear error when blob content is missing, including the encoding the API reported", async () => {
				const mockTree: TreeNode[] = [
					{ path: "huge-file.bin", mode: "100644", type: "blob", sha: BLOB1_SHA }
				];
				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, mockTree);
				await vault.readFromSource();

				// Simulate a blob response with no content field — e.g. encoding 'none'
				// returned by GitHub for unsupported blobs. We don't know the exact cause;
				// we just want the error to surface the encoding the API reported rather
				// than crashing with a meaningless TypeError.
				vi.spyOn(fakeOctokit, 'request').mockResolvedValueOnce({
					data: { encoding: 'none', sha: BLOB1_SHA, size: 150_000_000 }
				} as any);

				await expect(vault.readFileContent("huge-file.bin"))
					.rejects.toThrow(/huge-file\.bin.*none|none.*huge-file\.bin/);
			});
		});

		describe("Caching", () => {
			it("should return from cache when commit SHA hasn't changed", async () => {
				const mockTree: TreeNode[] = [
					{ path: "test.md", mode: "100644", type: "blob", sha: BLOB123_SHA }
				];
				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, mockTree);
				fakeOctokit.addBlob(BLOB123_SHA, "base64content");

				// Read once to populate cache.
				await vault.readFromSource();

				// Second read uses cache (only calls commits API to check for changes, not tree API)
				fakeOctokit.simulateError("GET /repos/{owner}/{repo}/git/trees/{tree_sha}",
					new Error("Shouldn't reach here if reading from cache"));
				const result = await vault.readFromSource();

				expect(result).toEqual({
					state: { "test.md": BLOB123_SHA },
					commitSha: COMMIT123_SHA,
					treeSha: TREE456_SHA
				});
			});

			it("should fetch latest content when remote tree SHA changed", async () => {
				// Initial state
				const mockTree1: TreeNode[] = [
					{ path: "file1.md", type: "blob", mode: "100644", sha: BLOB1_SHA }
				];
				fakeOctokit.setupInitialState(COMMIT123_SHA, TREE456_SHA, mockTree1);

				// First read - populates cache
				const result1 = await vault.readFromSource();
				expect(result1).toEqual({
					state: { "file1.md": BLOB1_SHA },
					commitSha: COMMIT123_SHA,
					treeSha: TREE456_SHA
				});

				// Simulate remote change - new commit with different tree
				const mockTree2: TreeNode[] = [
					{ path: "file1.md", type: "blob", mode: "100644", sha: BLOB2_SHA },
					{ path: "file2.md", type: "blob", mode: "100644", sha: BLOB3_SHA }
				];
				fakeOctokit.setupInitialState(COMMIT456_SHA, "tree789" as TreeSha, mockTree2);

				// Second read - should refetch because commit SHA changed
				const result2 = await vault.readFromSource();
				expect(result2).toEqual({
					state: {
						"file1.md": BLOB2_SHA,
						"file2.md": BLOB3_SHA
					},
					commitSha: COMMIT456_SHA,
					treeSha: "tree789",
				});
			});
		});
	});

	describe("Write Operations", () => {
		describe("applyChanges", () => {
			it("should create commit with file additions", async () => {
				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, []);

				const result = await vault.applyChanges(
					[{ path: "newfile.md", content: FileContent.fromPlainText("Hello World") }],
					[]
				);

				expect(result).toEqual({
					changes: [{ path: "newfile.md", type: "ADDED" }],
					commitSha: expect.not.stringMatching(PARENTCOMMIT123_SHA),
					treeSha: expect.not.stringMatching(TREE456_SHA),
					newState: { 'newfile.md': expect.any(String) }
				});

				// Verify the file was ADDED to the tree
				const currentTree = fakeOctokit.getCurrentTree();
				expect(currentTree).toEqual(expect.arrayContaining([
					expect.objectContaining({
						path: "newfile.md",
						type: "blob",
						mode: "100644"
					})
				]));
			});

			it("given the branch still points at the commit the sync read, should commit on top of it", async () => {
				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, []);

				const result = await vault.applyChanges(
					[{ path: "newfile.md", content: FileContent.fromPlainText("Hello World") }],
					[],
					{ expectedParentCommitSha: PARENTCOMMIT123_SHA }
				);

				expect(result.changes).toEqual([{ path: "newfile.md", type: "ADDED" }]);
				expect(fakeOctokit.getLatestCommitSha()).toBe(result.commitSha);
			});

			it("given another device committed after the sync read the branch, should refuse the push and leave the branch where it is", async () => {
				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, []);
				const otherDevice = new RemoteGitHubVault(
					"other-token", "testowner", "testrepo", "main", "other-device", "github.com");
				await otherDevice.applyChanges(
					[{ path: "other.md", content: FileContent.fromPlainText("from the other device") }],
					[]
				);
				const movedTo = fakeOctokit.getLatestCommitSha();

				await expect(vault.applyChanges(
					[{ path: "newfile.md", content: FileContent.fromPlainText("Hello World") }],
					[],
					{ expectedParentCommitSha: PARENTCOMMIT123_SHA }
				)).rejects.toMatchObject({ type: "remote_moved" });
				expect(fakeOctokit.getLatestCommitSha()).toBe(movedTo);
			});

			it("given the branch moved but the push has nothing to commit, should not fail the sync", async () => {
				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, []);
				const otherDevice = new RemoteGitHubVault(
					"other-token", "testowner", "testrepo", "main", "other-device", "github.com");
				await otherDevice.applyChanges(
					[{ path: "other.md", content: FileContent.fromPlainText("from the other device") }],
					[]
				);
				const movedTo = fakeOctokit.getLatestCommitSha();

				const result = await vault.applyChanges([], [], { expectedParentCommitSha: PARENTCOMMIT123_SHA });

				expect(result.changes).toEqual([]);
				expect(result.commitSha).toBe(movedTo);
			});

			it("given the branch moved and only a deletion is pending, should still refuse the push", async () => {
				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, []);
				const otherDevice = new RemoteGitHubVault(
					"other-token", "testowner", "testrepo", "main", "other-device", "github.com");
				await otherDevice.applyChanges(
					[{ path: "other.md", content: FileContent.fromPlainText("from the other device") }],
					[]
				);

				await expect(vault.applyChanges(
					[],
					["gone.md"],
					{ expectedParentCommitSha: PARENTCOMMIT123_SHA }
				)).rejects.toMatchObject({ type: "remote_moved" });
			});

			it("given a symlink entry (mode 120000) and content pushed to its path, should not convert it to a regular file (BUG: the node is created as 100644)", async () => {
				// Asserts today's (buggy) behavior for the scenario matrix row "symlink on remote,
				// pulled earlier as a regular file": every pushed node is created as 100644, so the
				// remote symlink is converted. When symlinks are handled, replace this expectation.
				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, [
					{ path: "link.md", type: "blob", mode: "120000", sha: "linkblob" as BlobSha }
				]);

				await vault.applyChanges(
					[{ path: "link.md", content: FileContent.fromPlainText("edited text") }],
					[]
				);

				expect(fakeOctokit.getCurrentTree()).toEqual([
					expect.objectContaining({ path: "link.md", type: "blob", mode: "100644" })
				]);
			});

			it("given content pushed to a symlink path, should log that the symlink is replaced by a regular file", async () => {
				const logSpy = vi.spyOn(fitLogger, 'log').mockImplementation(() => {});
				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, [
					{ path: "link.md", type: "blob", mode: "120000", sha: "linkblob" as BlobSha }
				]);

				await vault.applyChanges(
					[{ path: "link.md", content: FileContent.fromPlainText("edited text") }],
					[]
				);

				expect(logSpy).toHaveBeenCalledWith(
					expect.stringContaining("Pushing 'link.md' over a remote symlink")
				);
			});

			it("given a symlink path deleted, should log the deletion", async () => {
				const logSpy = vi.spyOn(fitLogger, 'log').mockImplementation(() => {});
				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, [
					{ path: "link.md", type: "blob", mode: "120000", sha: "linkblob" as BlobSha }
				]);

				await vault.applyChanges([], ["link.md"]);

				expect(logSpy).toHaveBeenCalledWith(
					expect.stringContaining("Deleting remote symlink 'link.md'")
				);
			});

			it("should handle file modifications", async () => {
				const mockTree: TreeNode[] = [
					{ path: "existing.md", type: "blob", mode: "100644", sha: "oldblob" as BlobSha }
				];

				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, mockTree);

				const result = await vault.applyChanges(
					[{ path: "existing.md", content: FileContent.fromPlainText("Updated content") }],
					[]
				);

				expect(result).toEqual({
					changes: [{ path: "existing.md", type: "MODIFIED" }],
					commitSha: expect.not.stringMatching(PARENTCOMMIT123_SHA),
					treeSha: expect.not.stringMatching(TREE456_SHA),
					newState: { "existing.md": expect.any(String) },
				});
			});

			it("should handle file deletions", async () => {
				const mockTree: TreeNode[] = [
					{ path: "todelete.md", type: "blob", mode: "100644", sha: BLOB1_SHA }
				];

				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, mockTree);

				const result = await vault.applyChanges(
					[],
					["todelete.md"]
				);

				expect(result).toEqual({
					changes: [{ path: "todelete.md", type: "REMOVED" }],
					commitSha: expect.not.stringMatching(PARENTCOMMIT123_SHA),
					treeSha: expect.not.stringMatching(TREE456_SHA),
					newState: {},
				});

				// Verify file was REMOVED from tree
				const currentTree = fakeOctokit.getCurrentTree();
				expect(currentTree?.find(n => n.path === "todelete.md")).toBeUndefined();
			});

			it("should handle binary files with base64 encoding", async () => {
				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, []);

				const result = await vault.applyChanges(
					[{ path: "image.png", content: FileContent.fromBase64("iVBORw0KGgo=") }],
					[]
				);

				expect(result).toEqual({
					changes: [{ path: "image.png", type: "ADDED" }],
					commitSha: expect.not.stringMatching(PARENTCOMMIT123_SHA),
					treeSha: expect.not.stringMatching(TREE456_SHA),
					newState: { "image.png": expect.any(String) },
				});
			});

			it("given binary content read from disk, should store it on the remote as base64 exactly as FileContent encodes it", async () => {
				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, []);
				// Bytes that are not valid UTF-8, so sending them as text would corrupt them.
				const bytes = new Uint8Array([0xff, 0x00, 0xfe, 0x80, 0x01]).buffer;

				await vault.applyChanges(
					[{ path: "image.png", content: FileContent.fromArrayBuffer(bytes, 'base64') }],
					[]
				);

				// The expected string comes from FileContent itself, so this checks that the vault
				// uploads what FileContent produces, not how base64 is computed.
				const [node] = fakeOctokit.getCurrentTree()!;
				expect(fakeOctokit.getBlob(node.sha as BlobSha)).toEqual({
					content: FileContent.fromArrayBuffer(bytes, 'base64').toBase64(),
					encoding: 'base64'
				});
			});

			it("should skip changes when no tree nodes created", async () => {
				const existingBlobSha = fakeOctokit.hashContent("Same content") as BlobSha;
				const mockTree: TreeNode[] = [
					{ path: "file.md", type: "blob", mode: "100644", sha: existingBlobSha }
				];

				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, mockTree);

				const result = await vault.applyChanges(
					[{ path: "file.md", content: FileContent.fromPlainText("Same content") }],
					[]
				);

				expect(result).toEqual({
					changes: [],
					commitSha: PARENTCOMMIT123_SHA, // Unchanged when no tree nodes created
					treeSha: TREE456_SHA, // Unchanged when no tree nodes created
					newState: { "file.md": expect.any(String) },
				});
				// Commit SHA should not have changed
				expect(fakeOctokit.getLatestCommitSha()).toBe(PARENTCOMMIT123_SHA);
			});

			it("should skip deletion when file doesn't exist on remote", async () => {
				const mockTree: TreeNode[] = [
					{ path: "other.md", type: "blob", mode: "100644", sha: BLOB1_SHA }
				];

				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, mockTree);

				const result = await vault.applyChanges(
					[],
					["nonexistent.md"]
				);

				expect(result).toEqual({
					changes: [],
					commitSha: PARENTCOMMIT123_SHA, // Unchanged when no changes
					treeSha: TREE456_SHA, // Unchanged when no changes
					newState: { "other.md": BLOB1_SHA },
				});
			});

			it("should handle mixed operations (add, modify, delete)", async () => {
				const mockTree: TreeNode[] = [
					{ path: "existing.md", type: "blob", mode: "100644", sha: "oldblob" as BlobSha },
					{ path: "todelete.md", type: "blob", mode: "100644", sha: "delblob" as BlobSha }
				];

				fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, mockTree);

				const result = await vault.applyChanges(
					[
						{ path: "new.md", content: FileContent.fromPlainText("New file") },
						{ path: "existing.md", content: FileContent.fromPlainText("Updated") }
					],
					["todelete.md"]
				);

				expect(result).toEqual({
					changes: expect.arrayContaining([
						{ path: "new.md", type: "ADDED" },
						{ path: "existing.md", type: "MODIFIED" },
						{ path: "todelete.md", type: "REMOVED" }
					]),
					commitSha: expect.anything(),
					treeSha: expect.anything(),
					newState: {
						"new.md": expect.any(String),
						"existing.md": expect.any(String),
					},
				});
			});

			describe("blob rejection bucketing", () => {
				function makeStatusError(status: number, message: string): Error {
					// Must include response: {} so wrapOctokitError treats it as an HTTP error
					// and re-throws as-is, preserving the status code.
					const err: any = new Error(message);
					err.status = status;
					err.response = {};
					return err;
				}
				const make422Error = () => makeStatusError(422, "input file size too large to process");
				const make413Error = () => makeStatusError(413, "Request Entity Too Large");
				const make403SizeError = () => makeStatusError(403, "This file is too large to process");
				const make403RateLimitError = () => makeStatusError(403, "You have exceeded a secondary rate limit");

				it.each([
					{ label: "422 (unprocessable entity)", makeError: make422Error, bucket: "skipped" as const, heuristic: false },
					{ label: "413 (request entity too large)", makeError: make413Error, bucket: "skipped" as const, heuristic: false },
					{ label: "403 with size keyword", makeError: make403SizeError, bucket: "skipped" as const, heuristic: true },
					{ label: "403 without size keywords", makeError: make403RateLimitError, bucket: "retriable" as const, heuristic: false },
				])("routes single-file $label rejection to $bucket bucket", async ({ makeError, bucket, heuristic }) => {
					fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, []);
					fakeOctokit.simulateError("POST /repos/{owner}/{repo}/git/blobs", makeError());

					const result = await vault.applyChanges(
						[{ path: "file.bin", content: FileContent.fromPlainText("x".repeat(100)) }],
						[]
					);

					// No commit created when no files succeed
					expect(result).toMatchObject({ changes: [], commitSha: PARENTCOMMIT123_SHA, treeSha: TREE456_SHA });

					if (bucket === "skipped") {
						expect(result).toMatchObject({ skippedPaths: ["file.bin"] });
						expect(result.rateLimitedPaths).toBeUndefined();
						expect(result.skippedWarning).toContain("file.bin");
						expect(result.skippedWarning).toContain(".gitignore");
						expect(result.skippedWarning?.includes("classified by error message keywords")).toBe(heuristic);
					} else {
						expect(result).toMatchObject({ rateLimitedPaths: ["file.bin"] });
						expect(result.skippedPaths).toBeUndefined();
					}
				});

				it("should skip only the 422 file and commit the rest when uploading multiple files", async () => {
					fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, []);
					// First blob creation (huge.mp4) will fail; second (small.md) will succeed
					fakeOctokit.simulateError("POST /repos/{owner}/{repo}/git/blobs", make422Error());

					const result = await vault.applyChanges(
						[
							{ path: "huge.mp4", content: FileContent.fromPlainText("x".repeat(100)) },
							{ path: "small.md", content: FileContent.fromPlainText("tiny note") },
						],
						[]
					);

					expect(result.skippedPaths).toEqual(["huge.mp4"]);
					expect(result.changes).toEqual([{ path: "small.md", type: "ADDED" }]);
					expect(result.newState).toEqual({ "small.md": expect.any(String) });
					// A new commit was created for the file that succeeded
					expect(result.commitSha).not.toBe(PARENTCOMMIT123_SHA);
				});

				it("should skip all upload files and still apply deletions when all uploads return 422", async () => {
					const existingTree: TreeNode[] = [
						{ path: "todelete.md", type: "blob", mode: "100644", sha: BLOB1_SHA }
					];
					fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, existingTree);
					fakeOctokit.simulatePersistentError("POST /repos/{owner}/{repo}/git/blobs", make422Error());

					const result = await vault.applyChanges(
						[
							{ path: "huge1.mp4", content: FileContent.fromPlainText("x") },
							{ path: "huge2.mp4", content: FileContent.fromPlainText("y") },
						],
						["todelete.md"]
					);

					fakeOctokit.clearError("POST /repos/{owner}/{repo}/git/blobs");
					expect([...result.skippedPaths!].sort()).toEqual(["huge1.mp4", "huge2.mp4"]);
					// Deletion still committed
					expect(result.changes).toEqual([{ path: "todelete.md", type: "REMOVED" }]);
					expect(result.newState).not.toHaveProperty("todelete.md");
					expect(result.commitSha).not.toBe(PARENTCOMMIT123_SHA);
				});

				it("should commit successfully uploaded files when some are rate-limited", async () => {
					fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, []);
					// Only the first blob call fails; second succeeds
					fakeOctokit.simulateError("POST /repos/{owner}/{repo}/git/blobs", make403RateLimitError());

					const result = await vault.applyChanges(
						[
							{ path: "rate-limited.md", content: FileContent.fromPlainText("blocked") },
							{ path: "ok.md", content: FileContent.fromPlainText("fine") },
						],
						[]
					);

					expect(result.rateLimitedPaths).toEqual(["rate-limited.md"]);
					expect(result.changes).toEqual([{ path: "ok.md", type: "ADDED" }]);
					expect(result.commitSha).not.toBe(PARENTCOMMIT123_SHA);
				});

				it("should throw VaultError for non-blob-rejection upload failures (unchanged behaviour)", async () => {
					fakeOctokit.setupInitialState(PARENTCOMMIT123_SHA, TREE456_SHA, []);
					const serverError: any = new Error("Internal server error");
					serverError.status = 500;
					serverError.response = {};
					fakeOctokit.simulateError("POST /repos/{owner}/{repo}/git/blobs", serverError);

					await expect(
						vault.applyChanges(
							[{ path: "file.md", content: FileContent.fromPlainText("content") }],
							[]
						)
					).rejects.toThrow(expect.objectContaining({ name: "VaultError" }));
				});
			});
		});
	});

	describe("Metadata Operations", () => {
		it("should always track all paths (no storage limitations)", () => {
			expect(vault.shouldTrackState("file.md")).toBe(true);
			expect(vault.shouldTrackState(".hidden")).toBe(true);
			expect(vault.shouldTrackState("_fit/file.md")).toBe(true);
			expect(vault.shouldTrackState(".obsidian/config")).toBe(true);
		});
	});

	describe("Error Handling", () => {
		describe("404 errors", () => {
			it("should distinguish between branch not found (repo exists)", async () => {
				// Arrange - repo exists but branch ref doesn't
				fakeOctokit.setRepoExists(true);
				// Don't set up any refs - getRef will fail with 404

				// Act & Assert
				await expect(vault.readFromSource()).rejects.toThrow(
					"Branch 'main' not found on repository 'testowner/testrepo'"
				);
			});

			it("should detect repository not found", async () => {
				// Arrange - repo doesn't exist
				fakeOctokit.setRepoExists(false);

				// Act & Assert
				await expect(vault.readFromSource()).rejects.toThrow(
					"Repository 'testowner/testrepo' not found"
				);
			});

			it("should fall back to generic message if checkRepoExists fails", async () => {
				// Arrange - getRef fails with 404, checkRepoExists also fails (e.g., 403)
				fakeOctokit.setRepoExists(true);
				const accessError: any = new Error("Access denied");
				accessError.status = 403;
				fakeOctokit.simulateError("GET /repos/{owner}/{repo}", accessError);

				// Act & Assert
				await expect(vault.readFromSource()).rejects.toThrow(
					"Repository 'testowner/testrepo' or branch 'main' not found"
				);
			});
		});

		describe("403 subtypes", () => {
			it("should distinguish rate limiting from a real credentials problem", async () => {
				// Arrange - 403 with rate-limit headers exhausted
				const rateLimitError: any = new Error("API rate limit exceeded");
				rateLimitError.status = 403;
				rateLimitError.response = {
					headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' },
				};
				fakeOctokit.simulateError("GET /repos/{owner}/{repo}/commits/{ref}", rateLimitError);

				// Act
				const error = await vault.readFromSource().catch(e => e);

				// Assert - not misreported as a token problem
				expect(error.type).toBe('authentication');
				expect(error.details).toMatchObject({
					authSubtype: 'rate_limited',
					rateLimitResetAt: 1700000000 * 1000,
				});
			});

			it("should distinguish org SSO enforcement from a real credentials problem", async () => {
				// Arrange - 403 with an SSO authorization header
				const ssoError: any = new Error("Resource protected by organization SAML enforcement");
				ssoError.status = 403;
				ssoError.response = {
					headers: { 'x-github-sso': 'required; url=https://github.com/orgs/acme/sso?authorization_request=abc123' },
				};
				fakeOctokit.simulateError("GET /repos/{owner}/{repo}/commits/{ref}", ssoError);

				// Act
				const error = await vault.readFromSource().catch(e => e);

				// Assert - not misreported as "check your token"
				expect(error.type).toBe('authentication');
				expect(error.details).toMatchObject({
					authSubtype: 'sso_required',
					ssoUrl: 'https://github.com/orgs/acme/sso?authorization_request=abc123',
				});
			});

			it("should fall back to a generic authentication error when 403 has no distinguishing header", async () => {
				// Arrange - 403 with no rate-limit or SSO signal
				const genericError: any = new Error("Resource not accessible by personal access token");
				genericError.status = 403;
				genericError.response = { headers: {} };
				fakeOctokit.simulateError("GET /repos/{owner}/{repo}/commits/{ref}", genericError);

				// Act
				const error = await vault.readFromSource().catch(e => e);

				// Assert
				expect(error.type).toBe('authentication');
				expect(error.details?.authSubtype).toBeUndefined();
			});
		});

		it("should log status and endpoint for every failed GitHub API request", async () => {
			// Arrange - repo exists but branch ref doesn't, so getRef fails with 404
			fakeOctokit.setRepoExists(true);
			const logSpy = vi.spyOn(fitLogger, 'log').mockImplementation(() => {});

			// Act
			await expect(vault.readFromSource()).rejects.toThrow();

			// Assert - the raw status/endpoint is captured before the error is
			// reclassified into a VaultError, so it's not lost by the time the
			// sync-level catch block logs the final failure.
			expect(logSpy).toHaveBeenCalledWith(
				'.. ❌ [RemoteVault] GitHub API request failed',
				expect.objectContaining({ status: 404 })
			);
		});
	});
});
