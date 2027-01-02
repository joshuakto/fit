/**
 * Tests to cover behaviors in the FitSync + real Fit components.
 *
 * These cover orchestration behaviors at the FitSync level using the real impl of Fit instead of
 * test doubles, only swapping out lower-level IVault deps to avoid overcomplicating them with
 * non-orchestration details and keep them remote-agnostic.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { FitSync } from './fitSync';
import { Fit } from './fit';
import { Vault } from 'obsidian';
import { FakeLocalVault, FakeObsidianVault, FakeRemoteVault, StubTFile } from './testUtils';
import { LocalVault } from './localVault';
import { RemoteGitHubVault } from './remoteGitHubVault';
import { DEFAULT_SETTINGS, FitSettings } from '@/fitSettings';
import { FITATTRIBUTES_PATH } from '@/fitAttributes';
import { LocalStores } from '@/localStores';
import { VaultError } from './vault';
import { fitLogger } from './logger';
import { FileContent } from './util/contentEncoding';
import { BlobSha, CommitSha } from './util/hashing';
import { REMOTE_DELETION_UNDONE_NOTE } from './util/changeTracking';
import FitNotice from './fitNotice';

/** Build a LocalStores object with sensible defaults, overriding as needed. */
function makeLocalStore(overrides: Partial<LocalStores> = {}): LocalStores {
	return {
		localShas: {},
		lastFetchedRemoteShas: {},
		lastFetchedCommitSha: null,
		unpushedFiles: {},
		...overrides
	};
}

describe('FitSync', () => {
	let localVault: FakeLocalVault;
	let remoteVault: FakeRemoteVault;
	let localStoreState: LocalStores;
	// Spies - MockInstance types inferred from method signatures
	let consoleLogSpy: MockInstance<typeof console.log>;
	let consoleErrorSpy: MockInstance<typeof console.error>;
	let fitLoggerLogSpy: MockInstance<typeof fitLogger.log>;
	let fitLoggerFlushSpy: MockInstance;

	// Realistic settings that get passed through to RemoteGitHubVault
	const testSettings = {
		pat: 'fake-test-token',
		githubHost: 'github.com',
		owner: 'test-owner',
		repo: 'test-repo',
		branch: 'test-branch',
		deviceName: 'test-device'
	};

	function createFit(initialLocalStoreState: LocalStores, pluginDir?: string) : Fit {
		const fit = new Fit(
			testSettings as FitSettings,
			initialLocalStoreState,
			{} as unknown as Vault,
			pluginDir);
		// Replace with fake implementations for testing
		fit.localVault = localVault as any;
		fit.remoteVault = remoteVault as any;

		return fit;
	}

	function createFitSync(pluginDir?: string) : FitSync {
		const fit = createFit(localStoreState, pluginDir);
		const saveLocalStoreCallback = async (updates: Partial<LocalStores>) => {
			// Update the shared state object so test assertions can verify the updates
			Object.assign(localStoreState, updates);
			// Also update Fit's internal state to maintain consistency
			fit.loadLocalStore(localStoreState);
			return Promise.resolve();
		};
		return new FitSync(fit, saveLocalStoreCallback);
	}

	/**
	 * Create a mock notice that records all method calls in sequence.
	 * Returns both the mock notice and an array of recorded calls for verification.
	 */
	function createMockNotice() {
		const calls: Array<{method: string, args: any[]}> = [];

		const mockNotice = {
			setMessage: vi.fn((...args: any[]) => {
				calls.push({ method: 'setMessage', args });
			}),
			remove: vi.fn((...args: any[]) => {
				calls.push({ method: 'remove', args });
			}),
			// Expose the calls array for verification
			_calls: calls
		};

		return mockNotice;
	}

	/**
	 * Simulate main.ts sync result handling logic.
	 * This covers error handling and user notification that currently lives outside FitSync.
	 * TODO: Expand to handle success cases with conflict notifications (showUnappliedConflicts)
	 *
	 * Coverage gap: main.ts lifecycle (loadLocalStore deserialization, saveLocalStoreCallback
	 * round-trip, settings-triggered saveLocalStore) is not exercised here. A dedicated
	 * integration test file for main.ts would catch field-omission bugs like the
	 * pendingClashes loadLocalStore regression — tracked in follow-up PR.
	 */
	async function syncAndHandleResult(fitSync: FitSync, notice: any) {
		const result = await fitSync.sync(notice);

		if (!result.success) {
			// Generate user-friendly message from structured sync error
			const errorMessage = fitSync.getSyncErrorMessage(result.error);
			const fullMessage = `Sync failed: ${errorMessage}`;

			// Show error to user (second param = true means sticky/error state)
			notice.setMessage(fullMessage, true);
		} else {
			// TODO: Simulate conflict handling for success cases
			// if (result.changeGroups) {
			//   showUnappliedConflicts(result.changeGroups);
			// }
		}

		return result;
	}

	/** Sync once with a fresh recording notice, returning both so a test can assert on either. */
	async function syncWithNotice(fitSync: FitSync) {
		const notice = createMockNotice();
		const result = await syncAndHandleResult(fitSync, notice);
		return { result, notice };
	}

	/** The last message a sync showed in its notice must match (the headline plus detail blocks). */
	function expectFinalNotice(notice: ReturnType<typeof createMockNotice>, message: RegExp) {
		expect(notice._calls.at(-1)).toEqual({ method: 'setMessage', args: [expect.stringMatching(message)] });
	}

	/** A sync that succeeded with nothing to resolve. */
	function expectCleanSync(result: Awaited<ReturnType<typeof syncAndHandleResult>>) {
		expect(result).toEqual(expect.objectContaining({ success: true, clash: [] }));
	}

	/**
	 * Helper to find and verify a specific fitLogger.log() call.
	 * Shows a clear diff if the message is found but metadata doesn't match.
	 */
	function expectLoggerCalledWith(message: string, expectedMetadata: any) {
		const allCalls = fitLoggerLogSpy.mock.calls;
		const matchingCall = allCalls.find((call) => call[0] === message);

		if (!matchingCall) {
			// Message not found - show which messages were logged
			const loggedMessages = allCalls.map((call) => call[0]);
			throw new Error(
				`Expected logger to be called with message:\n  "${message}"\n\n` +
				`But it was never called with that message. Logged messages:\n  ${loggedMessages.map((m) => `"${m}"`).join('\n  ')}`
			);
		}

		// Message found - check metadata
		const actualMetadata = matchingCall[1];
		expect(actualMetadata).toMatchObject(expectedMetadata);
	}

	beforeEach(() => {
		// Create fresh vault instances for each test
		localVault = new FakeLocalVault();
		remoteVault = new FakeRemoteVault(testSettings.owner, testSettings.repo, testSettings.branch);

		// Initialize local store state (empty/synced state)
		// Note: localStoreState is hoisted to test scope so assertions can verify its updates
		localStoreState = makeLocalStore({
			localShas: {},
			lastFetchedRemoteShas: {},
			lastFetchedCommitSha: 'commit-initial' as CommitSha
		});

		// Capture console output for debugging failed tests
		const consoleLogCapture: any[] = [];
		const consoleErrorCapture: any[] = [];

		consoleLogSpy = vi.spyOn(console, 'log').mockImplementation((...args) => {
			consoleLogCapture.push(['log', args]);
		});
		consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation((...args) => {
			consoleErrorCapture.push(['error', args]);
		});

		// Store captures for afterEach to access
		(global as any).__testConsoleCapture = { log: consoleLogCapture, error: consoleErrorCapture };

		// Spy on fitLogger to verify logging behavior
		fitLoggerLogSpy = vi.spyOn(fitLogger, 'log');
		// Spy on flushToFile but don't mock it - let it run to verify file write attempts
		fitLoggerFlushSpy = vi.spyOn(fitLogger as any, 'flushToFile');
	});

	afterEach(() => {
		// Check if test failed - if so, replay captured console output
		const testState = (expect as any).getState();
		const testFailed = testState.currentTestName && testState.assertionCalls > testState.numPassingAsserts;

		const captures = (global as any).__testConsoleCapture;
		// Restore console first (otherwise console.log won't work)
		consoleLogSpy.mockRestore();
		consoleErrorSpy.mockRestore();
		if (testFailed && captures && (captures.log.length > 0 || captures.error.length > 0)) {
			console.log('\n==================== CAPTURED CONSOLE OUTPUT (TEST FAILED) ====================');

			// Replay all captured logs in order
			for (const [, args] of captures.log) {
				console.log('[LOG]', ...args);
			}
			for (const [, args] of captures.error) {
				console.error('[ERROR]', ...args);
			}

			console.log('================================================================================\n');
		}

		// Clean up global
		delete (global as any).__testConsoleCapture;

		// Restore logger spies
		fitLoggerLogSpy.mockRestore();
		fitLoggerFlushSpy.mockRestore();
	});

	it('should only sync accumulated changes after failed sync, not report stale changes', async () => {
		// === SETUP: Initial synced state (empty vault) ===
		const fitSync = createFitSync();

		// === STEP 1: Add file A locally ===
		localVault.setFile('fileA.md', 'Content of file A');

		// === STEP 2: Attempt sync - FAILS during push (network error) ===
		// Simulate VaultError with network type (network connectivity issue)
		const networkError = VaultError.network("Couldn't reach GitHub API");
		remoteVault.setFailure(networkError);

		// Verify: Sync failed and error was shown to user
		const mockNotice1 = createMockNotice();
		await syncAndHandleResult(fitSync, mockNotice1);
		expect(mockNotice1._calls).toEqual([
			{ method: 'setMessage', args: ['Checking for changes...'] },
			{ method: 'setMessage', args: [
				"Sync failed: Couldn't reach GitHub API. Please check your internet connection.",
				true  // isError - sticky/error state
			]}
		]);

		// Verify: LocalStores NOT updated
		expect(localStoreState).toEqual(expect.objectContaining({
			localShas: {}, // Still empty
			lastFetchedCommitSha: 'commit-initial', // Unchanged
			lastFetchedRemoteShas: {}, // Still empty
		}));

		// Verify: Remote not updated
		expect(remoteVault.getAllFilesAsRaw()).toEqual({}); // Still empty

		// === STEP 3: Add file B locally (A still exists) ===
		localVault.setFile('fileB.md', 'Content of file B');

		// === STEP 4: Retry sync - SUCCEEDS (no failure set on vaults) ===
		const mockNotice2 = createMockNotice();
		const successResult = await syncAndHandleResult(fitSync, mockNotice2);
		expect(mockNotice2._calls).toEqual([
			{ method: 'setMessage', args: ['Checking for changes...'] },
			{ method: 'setMessage', args: ['Uploading local changes'] },
			{ method: 'setMessage', args: ['Writing remote changes to local'] },
			{ method: 'setMessage', args: ['Sync successful'] }
		]);

		// Verify: Both files A and B were synced (both are new vs baseline)
		expect(successResult).toEqual({
			success: true,
			changeGroups: expect.arrayContaining([
				{
					heading: expect.stringContaining('Remote file updates'),
					changes: expect.arrayContaining([
						expect.objectContaining({ path: 'fileA.md', type: 'ADDED' }),
						expect.objectContaining({ path: 'fileB.md', type: 'ADDED' })
					])
				}
			]),
			clash: []
		});

		// Verify: LocalStores updated with BOTH files
		expect(localStoreState).toEqual(expect.objectContaining({
			localShas: {
				'fileA.md': expect.anything(),
				'fileB.md': expect.anything()
			},
			lastFetchedCommitSha: expect.not.stringMatching('initial-commit'),
			lastFetchedRemoteShas: {
				'fileA.md': expect.anything(),
				'fileB.md': expect.anything()
			},
			unpushedFiles: {}
		}));

		// Verify: Remote has new commit and both files
		expect(remoteVault.getAllFilesAsRaw()).toEqual({
			'fileA.md': expect.anything(),
			'fileB.md': expect.anything()
		});
		expect(remoteVault.getCommitSha()).not.toBe('initial-commit');

		expect(fitLoggerLogSpy).toHaveBeenCalledWith(
			expect.stringContaining('[FitSync]'),
			expect.anything()
		);

		// Verify: Console.log was called (fitLogger.log always logs to console)
		expect(consoleLogSpy).toHaveBeenCalled();
	});

	it('should not write to _fit/ when local and remote clash to identical content', async () => {
		// Reproduces two devices independently producing the same edit (e.g. a third-party
		// sync plugin like TickTickSync applying the same task-completion metadata on both
		// devices within the same window) — both sides differ from baseline, but agree with
		// each other, so there's nothing to reconcile.
		localVault.setFile('note.md', 'Original content');
		await remoteVault.setFile('note.md', 'Original content');

		const remoteResult = await remoteVault.readFromSource();
		localStoreState = makeLocalStore({
			localShas: await localVault.readFromSource().then(r => r.state),
			lastFetchedRemoteShas: remoteResult.state,
			lastFetchedCommitSha: remoteResult.commitSha
		});
		const fitSync = createFitSync();

		// Both sides edit independently but converge on the same resulting text.
		localVault.setFile('note.md', 'Original content ✅ done');
		await remoteVault.setFile('note.md', 'Original content ✅ done');

		const mockNotice = createMockNotice();
		const result = await syncAndHandleResult(fitSync, mockNotice);

		expect(result).toEqual(expect.objectContaining({ success: true, clash: [] }));

		// No _fit/ copy written, local content untouched.
		expect(localVault.getAllFilesAsRaw()).toEqual({
			'note.md': 'Original content ✅ done'
		});

		// Baseline converges on the shared content SHA so future syncs don't re-flag it.
		const localSha = await LocalVault.fileSha1('note.md', FileContent.fromPlainText('Original content ✅ done'));
		expect(localStoreState.localShas['note.md']).toBe(localSha);
	});

	describe('Protected path handling (📁 shouldSyncPath filtering)', () => {
		it('should silently track remote 📁 .obsidian/ SHA without writing to _fit/', async () => {
			// === SETUP: Initial synced state ===
			const fitSync = createFitSync();

			// === STEP 1: Remote has files in .obsidian/ directory ===
			// These are filtered by BOTH shouldSyncPath (protected) and shouldTrackState (hidden)
			await remoteVault.applyChanges([
				{ path: '.obsidian/plugins/plugin1/main.js', content: FileContent.fromPlainText('Plugin code') },
				{ path: '.obsidian/unconfigured', content: FileContent.fromPlainText('{"theme":"dark"}') },
				{ path: 'normal.md', content: FileContent.fromPlainText('Normal file') }
			], []);

			// === STEP 2: Attempt sync ===
			const mockNotice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice);

			// Verify: Sync succeeded, protected files silently ignored (not treated as conflicts)
			expect(result).toEqual(expect.objectContaining({ success: true, clash: [] }));
			// Protected paths do not trigger conflict notice
			expect(mockNotice._calls).not.toContainEqual({
				method: 'setMessage',
				args: ['Synced with remote, unresolved conflicts written to _fit']
			});

			// Verify: Only normal file written locally — no _fit/ writes for protected paths
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'normal.md': 'Normal file'
			});

			// Verify: LocalStores - .obsidian/ files NOT tracked in localShas (filtered by shouldSyncPath)
			// Remote SHAs for protected paths stored in protectedPathShas for opt-in reconciliation
			expect(localStoreState).toMatchObject({
				localShas: {
					'normal.md': expect.any(String)  // Only normal file
				},
				lastFetchedRemoteShas: {
					'normal.md': expect.any(String)  // Only normal file (protected paths filtered)
				},
				protectedPathShas: {
					'.obsidian/unconfigured': expect.any(String),
					'.obsidian/plugins/plugin1/main.js': expect.any(String)
				}
			});
		});

		it('should exclude 📁 _fit/ directory from sync operations', async () => {
			// === SETUP: Initial synced state ===
			const fitSync = createFitSync();

			// === STEP 1: Create files in _fit/ directory locally ===
			localVault.setFile('_fit/conflict.md', 'Remote version saved locally');
			localVault.setFile('_fit/nested/file.md', 'Another conflict');
			localVault.setFile('normal.md', 'Normal file content');

			// === STEP 2: Attempt sync - should push normal.md but exclude _fit/ files ===
			const mockNotice1 = createMockNotice();
			const result1 = await syncAndHandleResult(fitSync, mockNotice1);

			// Verify: Only normal.md was pushed, _fit/ files excluded
			expect(result1).toEqual(expect.objectContaining({
				success: true,
				changeGroups: expect.arrayContaining([
					{
						heading: expect.stringContaining('Remote file updates'),
						changes: [expect.objectContaining({ path: 'normal.md', type: 'ADDED' })]
					}
				])
			}));

			// Verify: Remote does NOT have _fit/ files
			expect(Object.keys(remoteVault.getAllFilesAsRaw())).toEqual(['normal.md']);

			// === STEP 3: Simulate another device pushing files (including _fit/ edge case) ===
			// Manually add files and trigger commit SHA update by calling applyChanges
			await remoteVault.applyChanges([
				{ path: '_fit/remote-conflict.md', content: FileContent.fromPlainText('Remote _fit file content') },
				{ path: 'remote-normal.md', content: FileContent.fromPlainText('Normal remote file') }
			], []);

			// === STEP 4: Attempt sync - should pull remote-normal.md, silently ignore remote _fit/ ===
			const mockNotice2 = createMockNotice();
			const result2 = await syncAndHandleResult(fitSync, mockNotice2);

			// Verify: Normal file pulled, remote _fit/ file silently ignored (SHA tracked, not written)
			expect(result2).toEqual({
				success: true,
				changeGroups: expect.arrayContaining([
					{
						heading: expect.stringContaining('Local file updates'),
						changes: expect.arrayContaining([
							expect.objectContaining({ path: 'remote-normal.md', type: 'ADDED' })
						])
					}
				]),
				clash: []
			});

			// Verify: Final local vault state — no _fit/_fit/ write for remote _fit/ files
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'_fit/conflict.md': 'Remote version saved locally', // Local-only (created in step 1)
				'_fit/nested/file.md': 'Another conflict',          // Local-only (created in step 1)
				'normal.md': 'Normal file content',                 // Synced (created in step 1)
				'remote-normal.md': 'Normal remote file'            // Pulled from remote (step 4)
			});

			// Verify: LocalStores track different files:
			// - localShas: Only synced files (excludes _fit/ and other protected paths)
			// - lastFetchedRemoteShas: ALL remote files (unfiltered to detect changes correctly)
			expect(Object.keys(localStoreState.localShas).sort()).toEqual(['normal.md', 'remote-normal.md']);
			expect(Object.keys(localStoreState.lastFetchedRemoteShas).sort()).toEqual([
				'_fit/remote-conflict.md',  // Protected path - tracked in remote cache but not local cache
				'normal.md',
				'remote-normal.md'
			]);

			// Verify: Logger was called during sync operations
			expect(fitLoggerLogSpy).toHaveBeenCalledWith(
				expect.stringContaining('[FitSync]'),
				expect.anything()
			);
			expect(consoleLogSpy).toHaveBeenCalled();

			// Verify stat performance: Multiple files with nested paths
			const statLog = localVault.getStatLog();
			// No redundant stats - each path appears at most once
			const uniquePaths = new Set(statLog);
			expect(statLog.length).toBe(uniquePaths.size);
		});
		it('logs a protected-path detection breakdown covering all four buckets', async () => {
			const fitSync = createFitSync();
			localVault.setSyncHiddenFiles(true);
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({ '.obsidian/graph.json': { format: 'text' } }));
			// Local-only, no remote content yet -> untracked.
			localVault.setFile('.obsidian/hotkeys.json', '{}');

			await remoteVault.applyChanges([
				// Hard-denylisted regardless of remote content — a plugin-managed code asset.
				// FIT's own data.json is masked instead (format:"json" + scope:"subset" with
				// a field denylist), not on this hard-denylist.
				{ path: '.obsidian/plugins/some-plugin/main.js', content: FileContent.fromPlainText('console.log(1)') },
				// Tracked, no .fitattributes.json entry, no extension so no filetype default -> unconfigured.
				{ path: '.obsidian/unconfigured', content: FileContent.fromPlainText('theme=dark') },
				// Tracked and format:"text" -> actually syncing.
				{ path: '.obsidian/graph.json', content: FileContent.fromPlainText('{"colorGroups":[]}') },
			], []);

			await syncAndHandleResult(fitSync, createMockNotice());

			expectLoggerCalledWith('[FitSync] Protected-path detection', {
				trackedSyncing: ['.obsidian/graph.json'],
				hardDenylisted: ['.obsidian/plugins/some-plugin/main.js'],
				trackedUnconfigured: ['.obsidian/unconfigured'],
				untracked: ['.obsidian/hotkeys.json'],
			});
			const hintCall = fitLoggerLogSpy.mock.calls.find(
				(call) => typeof call[0] === 'string' && call[0].startsWith('[FitSync] Note: to stop syncing')
			);
			expect(hintCall).toBeDefined();
		});

		it('passes every untracked path to the logger, leaving truncation (and its marker) to the logger itself', async () => {
			const fitSync = createFitSync();
			localVault.setSyncHiddenFiles(true);
			const untrackedPaths = Array.from({ length: 45 }, (_, i) => `.obsidian/local-only-${String(i).padStart(2, '0')}.json`);
			for (const path of untrackedPaths) localVault.setFile(path, '{}');
			// Tracked, so the detection log fires even though no other bucket would need it.
			await remoteVault.applyChanges([
				{ path: '.obsidian/plugins/some-plugin/main.js', content: FileContent.fromPlainText('console.log(1)') },
			], []);

			await syncAndHandleResult(fitSync, createMockNotice());

			expectLoggerCalledWith('[FitSync] Protected-path detection', {
				trackedSyncing: [],
				hardDenylisted: ['.obsidian/plugins/some-plugin/main.js'],
				trackedUnconfigured: [],
				untracked: untrackedPaths,
			});
		});

		it('does not log the stop-syncing hint when no .obsidian/ path is actively syncing', async () => {
			const fitSync = createFitSync();
			// Tracked, no .fitattributes.json entry, no extension so no filetype default -> unconfigured,
			// never actually syncs -> no reason to hint "remove it to stop syncing".
			await remoteVault.applyChanges([
				{ path: '.obsidian/unconfigured', content: FileContent.fromPlainText('theme=dark') },
			], []);

			await syncAndHandleResult(fitSync, createMockNotice());

			const hintCall = fitLoggerLogSpy.mock.calls.find(
				(call) => typeof call[0] === 'string' && call[0].startsWith('[FitSync] Note: to stop syncing')
			);
			expect(hintCall).toBeUndefined();
		});

		it('does not log a protected-path detection line when there is no .obsidian/ activity', async () => {
			const fitSync = createFitSync();
			localVault.setFile('normal.md', 'Normal file content');

			await syncAndHandleResult(fitSync, createMockNotice());

			const detectionCall = fitLoggerLogSpy.mock.calls.find(
				(call) => call[0] === '[FitSync] Protected-path detection'
			);
			expect(detectionCall).toBeUndefined();
		});

		it('should not trigger junk clash on the sync after a path becomes trackable and format-eligible', async () => {
			// Simulate: remote has .obsidian/unconfigured, client A synced before the path was
			// tracked, then a .fitattributes.json entry appears (git-driven — not a local toggle)
			const fitSync = createFitSync();

			await remoteVault.applyChanges([
				{ path: '.obsidian/unconfigured', content: FileContent.fromPlainText('{"colorGroups":[]}') }
			], []);

			// First sync without a .fitattributes.json entry: caches SHA in protectedPathShas (no _fit/ write)
			await syncAndHandleResult(fitSync, createMockNotice());
			expect(localStoreState.protectedPathShas?.['.obsidian/unconfigured']).toBeTruthy();

			// .fitattributes.json now declares this path format:"text" (as if it appeared in git)
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({ '.obsidian/unconfigured': { format: 'text' } }));

			// Next sync: reconciliation should set baseline from protectedPathShas,
			// no junk clash even though local doesn't have the file yet
			const result = await syncAndHandleResult(fitSync, createMockNotice());

			// Should succeed with no conflicts — reconciliation handled it
			expect(result).toMatchObject({ success: true, clash: [] });
			// protectedPathShas entry should be cleared (path is now tracked)
			expect(localStoreState.protectedPathShas?.['.obsidian/unconfigured']).toBeUndefined();
			// File should now be in localShas (tracked)
			expect(localStoreState.localShas?.['.obsidian/unconfigured']).toBeTruthy();
		});

		it('should restore pre-reconciliation state when sync fails after opt-in mutation', async () => {
			// Kody bug: reconciliation mutates protectedPathShas/localShas/lastFetchedRemoteShas before
			// sync succeeds. If sync then fails, mutations leak into next attempt → missed reconciliation.
			const fitSync = createFitSync();

			// Remote has a .obsidian/ file that we'll opt in to
			await remoteVault.applyChanges([
				{ path: '.obsidian/unconfigured', content: FileContent.fromPlainText('{"colorGroups":[]}') }
			], []);

			// First sync without a .fitattributes.json entry: caches SHA in protectedPathShas
			await syncAndHandleResult(fitSync, createMockNotice());
			const cachedSha = localStoreState.protectedPathShas?.['.obsidian/unconfigured'];
			expect(cachedSha).toBeTruthy();

			// .fitattributes.json now declares this path format:"text"
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({ '.obsidian/unconfigured': { format: 'text' } }));

			// Second sync fails after reconciliation mutates state
			remoteVault.setFailure(VaultError.network("Couldn't reach GitHub API"));
			await syncAndHandleResult(fitSync, createMockNotice());

			// In-memory protectedPathShas must be restored to pre-reconciliation state
			// so next sync attempt can re-run reconciliation from the correct baseline.
			expect(fitSync.fit.protectedPathShas['.obsidian/unconfigured']).toBe(cachedSha);

			// Third sync (succeeds): reconciliation re-runs, no junk clash
			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toMatchObject({ success: true, clash: [] });
			expect(localStoreState.protectedPathShas?.['.obsidian/unconfigured']).toBeUndefined();
		});

		it('should surface a clash (not silently apply remote) when opting in a path whose local content differs from the last-glimpsed remote SHA', async () => {
			// protectedPathShas is only ever passively observed while a path is excluded —
			// it was never established by an actual sync, so it must not be trusted as a
			// baseline the moment local turns out to differ from it.
			const fitSync = createFitSync();
			const remoteContent = FileContent.fromPlainText('{"colorGroups":[]}');
			const remoteSha = await LocalVault.fileSha1('.obsidian/unconfigured', remoteContent);

			await remoteVault.applyChanges([
				{ path: '.obsidian/unconfigured', content: remoteContent }
			], []);

			// First sync without a .fitattributes.json entry: caches SHA in protectedPathShas, no download.
			await syncAndHandleResult(fitSync, createMockNotice());
			expect(localStoreState.protectedPathShas?.['.obsidian/unconfigured']).toBe(remoteSha);

			// Local independently has different content for this path (e.g. edited by Obsidian
			// itself while sync was off for it).
			localVault.setFile('.obsidian/unconfigured', '{"colorGroups":["different"]}');

			// .fitattributes.json now declares this path format:"text" (sync policy), and the
			// vault can now read hidden paths (readability) — two independent axes, both need setting.
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({ '.obsidian/unconfigured': { format: 'text' } }));
			localVault.setSyncHiddenFiles(true);

			const result = await syncAndHandleResult(fitSync, createMockNotice());

			// Must be a genuine clash, not a silent remote-wins overwrite. toEqual(objectContaining())
			// rather than toMatchObject so a failure here (e.g. success:false) still surfaces the
			// sibling `error` field instead of being hidden by a truncated diff.
			expect(result).toEqual(expect.objectContaining({
				success: true,
				clash: expect.arrayContaining([expect.objectContaining({ path: '.obsidian/unconfigured' })])
			}));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'.obsidian/unconfigured': '{"colorGroups":["different"]}',
				'_fit/.obsidian/unconfigured': '{"colorGroups":[]}',
				[FITATTRIBUTES_PATH]: JSON.stringify({ '.obsidian/unconfigured': { format: 'text' } })
			});
		});

		it('should treat opt-in as a clean no-op when local content already matches the last-glimpsed remote SHA', async () => {
			const fitSync = createFitSync();
			const sharedContent = FileContent.fromPlainText('{"colorGroups":[]}');
			const sharedSha = await LocalVault.fileSha1('.obsidian/unconfigured', sharedContent);

			await remoteVault.applyChanges([
				{ path: '.obsidian/unconfigured', content: sharedContent }
			], []);

			// First sync without a .fitattributes.json entry: caches SHA in protectedPathShas.
			await syncAndHandleResult(fitSync, createMockNotice());
			expect(localStoreState.protectedPathShas?.['.obsidian/unconfigured']).toBe(sharedSha);

			// Local independently already has the exact same content (e.g. two devices
			// converged, or the user copied it manually).
			localVault.setFile('.obsidian/unconfigured', '{"colorGroups":[]}');

			// .fitattributes.json now declares this path format:"text" (sync policy), and the
			// vault can now read hidden paths (readability) — two independent axes, both need setting.
			const fitAttributesContent = JSON.stringify({ '.obsidian/unconfigured': { format: 'text' } });
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);

			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({ success: true, clash: [] }));
			// No _fit/ write — this was a genuine no-op, not a resolved clash.
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'.obsidian/unconfigured': '{"colorGroups":[]}',
				[FITATTRIBUTES_PATH]: fitAttributesContent
			});

			// "Clean no-op" means a real baseline was established, not just a lucky first
			// pass — prove it behaviorally: a follow-up sync with nothing further changed
			// also reports nothing to do, rather than asserting the internal
			// localShas/protectedPathShas bookkeeping directly.
			const followUp = await syncAndHandleResult(fitSync, createMockNotice());
			expect(followUp).toEqual(expect.objectContaining({ success: true, clash: [] }));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'.obsidian/unconfigured': '{"colorGroups":[]}',
				[FITATTRIBUTES_PATH]: fitAttributesContent
			});
		});

		it('syncs a previously-observed .obsidian/ file directly (not to _fit/) once tracked and format-eligible', async () => {
			// Even with .fitattributes.json already configured, first-ever appearance of a
			// path's remote content is only observed (protectedPathShas), not synced, this
			// sync — the tracked-gate can't be satisfied within the very sync that first
			// establishes it. Reconciliation on the next sync pulls it. This is the same
			// two-sync shape as the opt-in tests above, just with format:"text" pre-configured
			// from the start rather than added in between.
			const fitSync = createFitSync();
			const fitAttributesContent = JSON.stringify({ '.obsidian/appearance.json': { format: 'text' } });
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				{ path: '.obsidian/appearance.json', content: FileContent.fromPlainText('{"theme":"dark"}') },
				{ path: 'normal.md', content: FileContent.fromPlainText('Normal file') }
			], []);

			await syncAndHandleResult(fitSync, createMockNotice());
			expect(localVault.getAllFilesAsRaw()['.obsidian/appearance.json']).toBeUndefined();

			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({ success: true }));
			// Synced directly; not saved to _fit/
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'.obsidian/appearance.json': '{"theme":"dark"}',
				'normal.md': 'Normal file',
				[FITATTRIBUTES_PATH]: fitAttributesContent
			});
			expect(localStoreState.localShas['.obsidian/appearance.json']).toBeDefined();
		});

		it('leaves an unedited .obsidian/ file on disk when remote removes it, instead of deleting it, and reports it once as a change', async () => {
			// Remote deletion is the only "stop syncing this path" signal git-mask tracking
			// has, so it's ambiguous with "the file was actually deleted". Resolve
			// conservatively: never auto-delete a locally-unedited .obsidian/ file just
			// because it's gone from the repo. Reported once, this sync only, in the ordinary
			// changeGroups report (not persisted state — see docs/sync-logic.md; a prior
			// persisted-list design, pendingUntrackedPaths, was removed as unnecessary). Tagged
			// MODIFIED with a note rather than REMOVED: nothing was deleted, and REMOVED's
			// styling (red, trash icon) would misrepresent a path explicitly left in place.
			const fitSync = createFitSync();
			const fitAttributesContent = JSON.stringify({ '.obsidian/appearance.json': { format: 'text' } });
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				{ path: '.obsidian/appearance.json', content: FileContent.fromPlainText('{"theme":"dark"}') },
			], []);

			// Two syncs to establish tracking (same two-sync shape as the opt-in tests above).
			await syncAndHandleResult(fitSync, createMockNotice()); // 1st: observes remote content, caches SHA only, no local write yet
			await syncAndHandleResult(fitSync, createMockNotice()); // 2nd: reconciles, writes file locally, establishes tracked baseline
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'.obsidian/appearance.json': '{"theme":"dark"}',
				[FITATTRIBUTES_PATH]: fitAttributesContent
			});

			// Untrack via remote removal, with no local edit in between.
			await remoteVault.applyChanges([], ['.obsidian/appearance.json']);
			const notice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, notice);

			expect(result).toEqual(expect.objectContaining({
				success: true,
				changeGroups: expect.arrayContaining([
					expect.objectContaining({
						heading: expect.stringContaining('Local file updates'),
						changes: expect.arrayContaining([
							expect.objectContaining({
								path: '.obsidian/appearance.json',
								type: 'MODIFIED',
								note: expect.stringContaining('no longer tracked remotely')
							})
						])
					})
				])
			}));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'.obsidian/appearance.json': '{"theme":"dark"}',
				[FITATTRIBUTES_PATH]: fitAttributesContent
			});

			// A further no-op sync doesn't re-report it — it was a one-time fact about the
			// transition, not an ongoing status.
			const secondResult = await syncAndHandleResult(fitSync, createMockNotice());
			expect(secondResult).toEqual(expect.objectContaining({
				success: true,
				changeGroups: [
					{ heading: expect.stringContaining('Local file updates'), changes: [] },
					{ heading: expect.stringContaining('Remote file updates'), changes: [] }
				]
			}));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'.obsidian/appearance.json': '{"theme":"dark"}',
				[FITATTRIBUTES_PATH]: fitAttributesContent
			});

			// Deleting the file locally: since remote has nothing for this path either, nothing is pushed.
			await localVault.applyChanges([], ['.obsidian/appearance.json']);
			const finalResult = await syncAndHandleResult(fitSync, createMockNotice());

			expect(finalResult).toEqual(expect.objectContaining({ success: true }));
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent
			});
		});

		it('treats a locally-edited .obsidian/ path as an ordinary clash (not an untrack notice) when remote also removes it', async () => {
			// Distinguishes the ambiguous case (no local edit -> untrackNotices, see the test
			// above) from the unambiguous one: a genuine local edit coinciding with a remote
			// removal is a real clash, same as for any ordinary tracked file, and must not be
			// swallowed into the softer "maybe untracked" bucket.
			const fitSync = createFitSync();
			const fitAttributesContent = JSON.stringify({ '.obsidian/appearance.json': { format: 'text' } });
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				{ path: '.obsidian/appearance.json', content: FileContent.fromPlainText('{"theme":"dark"}') },
			], []);

			await syncAndHandleResult(fitSync, createMockNotice()); // 1st: observes remote content, caches SHA only
			await syncAndHandleResult(fitSync, createMockNotice()); // 2nd: reconciles, writes file locally, establishes tracked baseline

			localVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			await remoteVault.applyChanges([], ['.obsidian/appearance.json']);
			const notice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, notice);

			expect(result).toEqual(expect.objectContaining({
				success: true,
				changeGroups: [
					{ heading: expect.stringContaining('Local file updates'), changes: [] },
					{ heading: expect.stringContaining('Remote file updates'), changes: [] }
				],
				clash: [{ path: '.obsidian/appearance.json', localState: 'MODIFIED', remoteOp: 'REMOVED' }]
			}));
			expect(notice._calls.at(-1)?.args[0]).toContain('ignored remote deletion of locally changed files');
			// Local edit preserved, not silently deleted or re-baselined without record.
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'.obsidian/appearance.json': '{"theme":"light"}',
				[FITATTRIBUTES_PATH]: fitAttributesContent
			});

			// Known limitation (no data lost): reported only on this sync, never recorded, and the
			// edit is baselined as if synced. Not pushed on purpose: removal can mean "stop syncing".
			const laterResult = await syncAndHandleResult(fitSync, createMockNotice());
			expect(laterResult).toEqual(expect.objectContaining({ success: true, clash: [] }));
			expect(remoteVault.getAllFilesAsRaw()).toEqual({ [FITATTRIBUTES_PATH]: fitAttributesContent });
			// Nothing recorded: a pending entry would make Explain advertise a _fit/ copy that was never written.
			expect(localStoreState.pendingClashes).toEqual([]);

			// A further local edit is a plain change against the stale baseline: pushed, re-creating the file.
			localVault.setFile('.obsidian/appearance.json', '{"theme":"edited again"}');
			await syncAndHandleResult(fitSync, createMockNotice());
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/appearance.json': '{"theme":"edited again"}'
			});
		});

		it('deleting a tracked format:"text" .obsidian/ path locally pushes the deletion to remote', async () => {
			// format:"text" paths go through the same compareFileStates REMOVED handling as any
			// ordinary tracked file (baseline present + now absent -> push delete), so a local
			// deletion here actually removes remote's copy - no resurrection on the next sync.
			// See docs/sync-scenario-matrix.md's scope:"subset" self-heal row for the contrast.
			const fitSync = createFitSync();
			const fitAttributesContent = JSON.stringify({ '.obsidian/appearance.json': { format: 'text' } });
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				{ path: '.obsidian/appearance.json', content: FileContent.fromPlainText('{"theme":"dark"}') },
			], []);
			await syncAndHandleResult(fitSync, createMockNotice()); // 1st: observes remote content, caches SHA only
			await syncAndHandleResult(fitSync, createMockNotice()); // 2nd: reconciles, writes file locally, establishes tracked baseline

			localVault.deleteFile('.obsidian/appearance.json'); // user deletes the local file
			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(remoteVault.getAllFilesAsRaw()).toEqual({ [FITATTRIBUTES_PATH]: fitAttributesContent });

			// No resurrection on a further sync - remote's copy is really gone, not just observed absent.
			const followUp = await syncAndHandleResult(fitSync, createMockNotice());
			expect(followUp).toEqual(expect.objectContaining({ success: true }));
			expect(localVault.getAllFilesAsRaw()).toEqual({ [FITATTRIBUTES_PATH]: fitAttributesContent });
		});

		it('a local edit after an untrack announcement re-pushes the path normally', async () => {
			// The announcement is one-time and non-blocking — an active local edit after it
			// fires is an unambiguous re-adoption signal and pushes normally, same as any other
			// tracked path. Nothing to "clear" since nothing was persisted in the first place.
			const fitSync = createFitSync();
			const fitAttributesContent = JSON.stringify({ '.obsidian/appearance.json': { format: 'text' } });
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				{ path: '.obsidian/appearance.json', content: FileContent.fromPlainText('{"theme":"dark"}') },
			], []);
			await syncAndHandleResult(fitSync, createMockNotice()); // 1st: observes remote content, caches SHA only
			await syncAndHandleResult(fitSync, createMockNotice()); // 2nd: reconciles, writes file locally, establishes tracked baseline

			await remoteVault.applyChanges([], ['.obsidian/appearance.json']);
			await syncAndHandleResult(fitSync, createMockNotice()); // untrack sync: file left in place, reported once

			localVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // local edit after the notice: re-adopts, pushes normally
			expect(remoteVault.getAllFilesAsRaw()['.obsidian/appearance.json']).toBe('{"theme":"light"}');
		});

		it('re-establishes a baseline quietly (no push) for a re-eligible path whose local content already matches remote', async () => {
			// Local file present throughout, matching remote when the rule comes back — asserts
			// the "genuinely safe" no-op path, not the "stuck forever" bug itself (see next test
			// and docs/sync-logic.md § Tracking transition).
			const fitSync = createFitSync();
			const textRule = await givenTrackedTextPath(fitSync, '.obsidian/foo', '{"theme":"dark"}');
			expect(localStoreState.localShas['.obsidian/foo']).toBeDefined();

			// Rule removed: path ineligible, localShas dropped, lastFetchedRemoteShas untouched.
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({}));
			await syncAndHandleResult(fitSync, createMockNotice());
			expect(localStoreState.localShas['.obsidian/foo']).toBeUndefined();
			expect(localStoreState.lastFetchedRemoteShas['.obsidian/foo']).toBeDefined();

			// Rule re-added; remote content never changed. (This sync also pushes the
			// .fitattributes.json edit itself — unrelated; assertion below is scoped to
			// appearance.json.)
			localVault.setFile(FITATTRIBUTES_PATH, textRule);
			const result = await syncAndHandleResult(fitSync, createMockNotice());

			// Quiet baseline no-op, not a push (content already matched).
			expect(result).toEqual(expect.objectContaining({
				success: true,
				changeGroups: expect.arrayContaining([
					expect.objectContaining({
						heading: expect.stringContaining('Remote file updates'),
						changes: expect.not.arrayContaining([
							expect.objectContaining({ path: '.obsidian/foo' })
						])
					})
				])
			}));
			expect(localVault.getAllFilesAsRaw()['.obsidian/foo']).toBe('{"theme":"dark"}');
			expect(localStoreState.localShas['.obsidian/foo']).toBeDefined();
		});

		/**
		 * A `.obsidian/` path with a `format:"text"` rule and remote content, synced twice: the first sync
		 * observes the remote content, the second reconciles it into a tracked baseline. Returns the rule.
		 */
		async function givenTrackedTextPath(fitSync: FitSync, path: string, remoteContent: string) {
			const textRule = JSON.stringify({ [path]: { format: 'text' } });
			localVault.setFile(FITATTRIBUTES_PATH, textRule);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.applyChanges([{ path, content: FileContent.fromPlainText(remoteContent) }], []);
			await syncWithNotice(fitSync); // 1st: observes remote content, caches SHA only
			await syncWithNotice(fitSync); // 2nd: reconciles, establishes tracked baseline
			return textRule;
		}

		it('leaves a re-eligible path alone while its local file cannot be read, then reconciles it once it can', async () => {
			// An unreadable file is neither absent (which would pull remote's copy over it) nor
			// provably different (which would clash): it is retried, see docs/sync-logic.md § Unreadable local files.
			const fitSync = createFitSync();
			const textRule = await givenTrackedTextPath(fitSync, '.obsidian/foo', '{"theme":"dark"}');
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({}));
			await syncWithNotice(fitSync); // path goes ineligible
			localVault.setFile('.obsidian/foo', '{"theme":"light"}'); // local edit while ineligible
			localVault.setUnreadableFiles(['.obsidian/foo']);
			localVault.setFile(FITATTRIBUTES_PATH, textRule);

			const { result } = await syncWithNotice(fitSync);

			expectCleanSync(result);
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: textRule, // pushed below, not touched locally
				'.obsidian/foo': '{"theme":"light"}', // the unreadable file is untouched, and no _fit/ copy is written
			});

			localVault.setUnreadableFiles([]);
			const { result: followUp } = await syncWithNotice(fitSync);

			expect(followUp).toEqual(expect.objectContaining({
				success: true,
				clash: [{ path: '.obsidian/foo', localState: 'ADDED', remoteOp: 'ADDED' }],
			}));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'_fit/.obsidian/foo': '{"theme":"dark"}', // readable now and differing from remote: the ordinary clash
				[FITATTRIBUTES_PATH]: textRule,
				'.obsidian/foo': '{"theme":"light"}',
			});
		});

		it('does not push a re-eligible path over remote when only the reconcile read fails and the scan then reads it', async () => {
			// The two reads are independent: if the reconcile cannot compare local with what was last
			// seen on remote, the scan reading it successfully must not turn it into a local-only ADDED.
			const fitSync = createFitSync();
			const textRule = await givenTrackedTextPath(fitSync, '.obsidian/foo', '{"theme":"dark"}');
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({}));
			await syncWithNotice(fitSync); // path goes ineligible
			localVault.setFile('.obsidian/foo', '{"theme":"light"}'); // local edit while ineligible
			localVault.failNextReadOf('.obsidian/foo'); // reconcile's read fails once; the scan and later reads succeed
			localVault.setFile(FITATTRIBUTES_PATH, textRule);

			const { result } = await syncWithNotice(fitSync);

			expectCleanSync(result);
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: textRule, // the rules edit itself, pushed as usual
				'.obsidian/foo': '{"theme":"dark"}', // not overwritten by local's edit
			});
		});

		it('Explain reports a re-eligible path deferred as unreadable by the last sync once it can be read', async () => {
			// Deferral is for one sync only; it must not keep hiding the path from Explain afterwards.
			const fitSync = createFitSync();
			const textRule = await givenTrackedTextPath(fitSync, '.obsidian/foo', '{"theme":"dark"}');
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({}));
			await syncWithNotice(fitSync); // path goes ineligible
			localVault.setFile('.obsidian/foo', '{"theme":"light"}'); // local edit while ineligible
			localVault.setUnreadableFiles(['.obsidian/foo']);
			localVault.setFile(FITATTRIBUTES_PATH, textRule);
			await syncWithNotice(fitSync); // deferred: unreadable
			localVault.setUnreadableFiles([]);

			const explanation = await fitSync.explainStatus();

			expect(explanation).toEqual({
				kind: 'issues',
				fitAttributesNote: null,
				scanNote: null,
				sections: [{
					heading: '1 local change pending next sync',
					description: 'These local edits will be pushed the next time you run Fit Sync.',
					items: [{ cls: 'file-ADDED', path: '.obsidian/foo' }], // no longer hidden by last sync's deferral
				}],
			});
		});

		it('pulls fresh content for a re-eligible path whose local file was deleted while ineligible', async () => {
			// The actual stuck-forever bug: local file absent when the path becomes eligible
			// again, remote content never changed (see docs/sync-logic.md § Tracking transition).
			const fitSync = createFitSync();
			const textRule = await givenTrackedTextPath(fitSync, '.obsidian/foo', '{"theme":"dark"}');
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({}));
			await syncWithNotice(fitSync); // path goes ineligible
			await localVault.applyChanges([], ['.obsidian/foo']); // local file deleted while ineligible

			localVault.setFile(FITATTRIBUTES_PATH, textRule);
			const { result } = await syncWithNotice(fitSync);

			expect(result).toEqual(expect.objectContaining({
				success: true,
				changeGroups: expect.arrayContaining([
					expect.objectContaining({
						heading: expect.stringContaining('Local file updates'),
						changes: expect.arrayContaining([
							expect.objectContaining({ path: '.obsidian/foo', type: 'ADDED' })
						])
					})
				])
			}));
			expect(localVault.getAllFilesAsRaw()['.obsidian/foo']).toBe('{"theme":"dark"}');
		});

		it('does not disturb an unresolved .obsidian/ clash even when the path also qualifies as a reconcile candidate', async () => {
			// Guards the pendingClashes exclusion in the reconcile predicate — without it, an
			// unresolved clash's cleared baseline looks identical to "never synced".
			const fitSync = createFitSync();
			const textRule = JSON.stringify({ '.obsidian/appearance.json': { format: 'text' } });
			localVault.setFile(FITATTRIBUTES_PATH, textRule);
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				{ path: '.obsidian/appearance.json', content: FileContent.fromPlainText('{"theme":"dark"}') },
			], []);
			await syncAndHandleResult(fitSync, createMockNotice()); // 1st: observes remote content, caches SHA only
			await syncAndHandleResult(fitSync, createMockNotice()); // 2nd: reconciles, establishes tracked baseline

			// Both sides change independently -> unresolved clash, localShas cleared.
			localVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			await remoteVault.applyChanges([
				{ path: '.obsidian/appearance.json', content: FileContent.fromPlainText('{"theme":"solarized"}') },
			], []);
			await syncAndHandleResult(fitSync, createMockNotice());
			expect(localStoreState).toEqual(expect.objectContaining({
				pendingClashes: expect.arrayContaining(['.obsidian/appearance.json']),
				localShas: expect.not.objectContaining({ '.obsidian/appearance.json': expect.anything() })
			}));

			// A further sync (still unresolved) must not silently re-baseline the path.
			await syncAndHandleResult(fitSync, createMockNotice());
			expect(localStoreState.pendingClashes).toContain('.obsidian/appearance.json');
			expect(localVault.getAllFilesAsRaw()['.obsidian/appearance.json']).toBe('{"theme":"light"}');
		});

		it('an untrack notice (changeGroups) and an unrelated rate-limited push (syncNotice) both surface from the same sync', async () => {
			// syncNotice.setMessage used to be called once per condition, last-write-wins, so a
			// rate-limited retry warning could be silently discarded by an untrack-notice call
			// set later (or vice versa). Fixed two ways: syncNotice's own conditions are now
			// composed into one message instead of clobbering each other, and the untrack notice
			// moved to changeGroups entirely (a change report, not a sync concern) so it no
			// longer competes with syncNotice's text at all.
			const fitSync = createFitSync();
			const fitAttributesContent = JSON.stringify({ '.obsidian/appearance.json': { format: 'text' } });
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				{ path: '.obsidian/appearance.json', content: FileContent.fromPlainText('{"theme":"dark"}') },
			], []);
			await syncAndHandleResult(fitSync, createMockNotice()); // 1st: observes remote content, caches SHA only
			await syncAndHandleResult(fitSync, createMockNotice()); // 2nd: reconciles, writes file locally, establishes tracked baseline

			await remoteVault.applyChanges([], ['.obsidian/appearance.json']);
			localVault.setFile('blocked.md', 'blocked content');
			remoteVault.setRateLimitedPaths(['blocked.md']);

			const notice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, notice);

			const finalMessage = notice.setMessage.mock.calls.at(-1)?.[0] as string;
			expect(finalMessage).toEqual(expect.stringContaining('blocked.md'));
			expect(result).toEqual(expect.objectContaining({
				success: true,
				changeGroups: expect.arrayContaining([
					expect.objectContaining({
						heading: expect.stringContaining('Local file updates'),
						changes: expect.arrayContaining([
							expect.objectContaining({
								path: '.obsidian/appearance.json',
								type: 'MODIFIED',
								note: expect.stringContaining('no longer tracked remotely')
							})
						])
					})
				])
			}));
		});

		it('pushes local edits to an already-tracked .obsidian/ path even when syncHiddenFiles is off', async () => {
			// Discovery-gap fix: shouldTrackState alone isn't enough — LocalVault's recursive
			// hidden-path scan (which is what normally makes a path a discovery *candidate* in
			// the first place) is skipped entirely when syncHiddenFiles is off. Without an
			// explicit per-path probe for tracked paths, a local edit here would go silently
			// undetected — not because it's excluded, but because it's never even looked at.
			const fitSync = createFitSync();
			const fitAttributesContent = JSON.stringify({ '.obsidian/appearance.json': { format: 'text' } });
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				{ path: '.obsidian/appearance.json', content: FileContent.fromPlainText('{"theme":"dark"}') },
			], []);

			// Two syncs to establish tracking (same two-sync shape as the opt-in tests above).
			await syncAndHandleResult(fitSync, createMockNotice());
			await syncAndHandleResult(fitSync, createMockNotice());
			expect(localStoreState.localShas['.obsidian/appearance.json']).toBeDefined();

			// Now turn hidden-file scanning off — the setting this fix is specifically about —
			// and edit the already-tracked path locally.
			localVault.setSyncHiddenFiles(false);
			localVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');

			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(remoteVault.getAllFilesAsRaw()['.obsidian/appearance.json']).toBe('{"theme":"light"}');
		});

		it('syncs .obsidian/workspace.json like any other path when explicitly opted in via .fitattributes.json', async () => {
			// workspace.json/-mobile.json are not hard-denylisted or otherwise special-cased —
			// they follow the ordinary git-presence + format:"text" rule. An explicit opt-in
			// here must not be silently overridden.
			const fitSync = createFitSync();
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({ '.obsidian/workspace.json': { format: 'text' } }));

			await remoteVault.applyChanges([
				{ path: '.obsidian/workspace.json', content: FileContent.fromPlainText('{}') },
				{ path: 'normal.md', content: FileContent.fromPlainText('Normal file') }
			], []);

			// Two syncs to establish tracking (same two-sync shape as other opt-in tests).
			await syncAndHandleResult(fitSync, createMockNotice());
			await syncAndHandleResult(fitSync, createMockNotice());

			expect(localVault.getAllFilesAsRaw()['.obsidian/workspace.json']).toBe('{}');
			expect(localVault.getAllFilesAsRaw()['_fit/.obsidian/workspace.json']).toBeUndefined();
		});

		it.each(['.css', '.md', '.txt', '.CSS', '.Md'])('syncs a tracked %s path as format:"text" with no .fitattributes.json entry', async (ext) => {
			const fitSync = createFitSync();
			localVault.setSyncHiddenFiles(true);
			const path = `.obsidian/snippets/custom${ext}`;

			await remoteVault.applyChanges([
				{ path, content: FileContent.fromPlainText('content') },
			], []);

			// Two syncs to establish tracking (same two-sync shape as other opt-in tests).
			await syncAndHandleResult(fitSync, createMockNotice());
			await syncAndHandleResult(fitSync, createMockNotice());

			expect(localVault.getAllFilesAsRaw()).toEqual({
				// Synced via the filetype heuristic alone — no .fitattributes.json entry exists.
				[path]: 'content'
				// No _fit/ clash copy: nothing local to conflict with on first sync.
			});
		});

		it('leaves a .obsidian/ path with no extension (no filetype default) detection-only, with no .fitattributes.json entry', async () => {
			const fitSync = createFitSync();
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				// No extension at all, so no filetype heuristic applies (unlike .css/.md/.txt
				// above, or .json/.canvas below) — genuinely stays detection-only.
				{ path: '.obsidian/unconfigured', content: FileContent.fromPlainText('theme=dark') },
			], []);

			await syncAndHandleResult(fitSync, createMockNotice());
			await syncAndHandleResult(fitSync, createMockNotice());

			expect(localVault.getAllFilesAsRaw()).toEqual({});
		});

		it('syncs a tracked .json path via the scope:"subset" default with no .fitattributes.json entry', async () => {
			const fitSync = createFitSync();
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				// .json gets the same filetype default as .css/.md/.txt above — format:"json"
				// — but for a protected path that alone resolves scope:"subset" too (the
				// .obsidian/ default), which is a real, complete, sync-eligible config, not
				// an incomplete one. No .fitattributes.json entry needed to activate it.
				{ path: '.obsidian/appearance.json', content: FileContent.fromPlainText('{"theme":"dark"}') },
			], []);

			// Two syncs: first records the remote SHA (protectedPathShas), second reconciles
			// and actually pulls — same two-sync activation shape as any other .obsidian/ path.
			await syncAndHandleResult(fitSync, createMockNotice());
			await syncAndHandleResult(fitSync, createMockNotice());

			expect(localVault.getAllFilesAsRaw()).toEqual({
				'.obsidian/appearance.json': expect.stringOfJson({"theme": "dark"}),
			});
		});

		it('an explicit format:"json" entry overrides the .css heuristic, syncing via the scope:"subset" default instead of format:"text"', async () => {
			const fitSync = createFitSync();
			// Note: this path is named .css, but its content must actually be valid JSON —
			// format:"json" runs it through the subset masking lane regardless of extension.
			const fitAttributesContent = '{".obsidian/snippets/custom.css":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				{ path: '.obsidian/snippets/custom.css', content: FileContent.fromPlainText('{"color":"red"}') },
			], []);

			await syncAndHandleResult(fitSync, createMockNotice());
			await syncAndHandleResult(fitSync, createMockNotice());

			// Explicit config wins over the .css heuristic's format:"text" default — this
			// path is now format:"json", and (with no explicit scope) defaults to
			// scope:"subset" like any other protected path, which is a complete, eligible
			// config on its own — no scope:"full" override needed to activate it.
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/snippets/custom.css': expect.stringOfJson({"color": "red"}),
			});
		});

		it('should block .obsidian/plugins/fit/data.json even with a .fitattributes.json entry (hard denylist)', async () => {
			const fitSync = createFitSync();
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({ '.obsidian/plugins/fit/data.json': { format: 'text' } }));

			await remoteVault.applyChanges([
				{ path: '.obsidian/plugins/fit/data.json', content: FileContent.fromPlainText('{"pat":"secret"}') },
			], []);

			const mockNotice = createMockNotice();
			await syncAndHandleResult(fitSync, mockNotice);

			// Hard-denylisted — wins over any .fitattributes.json configuration, contains the PAT
			expect(localVault.getAllFilesAsRaw()['.obsidian/plugins/fit/data.json']).toBeUndefined();
		});

		describe('shouldSyncPath — dynamic ownDataPath', () => {
			it('excludes own data.json from the normal pipeline when pluginDir matches install dir (diverted to the subset-scope lane, not blocked)', () => {
				const fit = new Fit(
					testSettings as FitSettings,
					makeLocalStore(),
					{} as unknown as Vault,
					'.obsidian/plugins/fit-dev'
				);
				fit.localShas['.obsidian/plugins/fit-dev/data.json'] = 'some-sha' as BlobSha;
				// false here means "handled by FitSync.syncSubsetScopePaths instead", not
				// "never synced" — own data.json is forced format:"json" + scope:"subset",
				// not hard-denylisted (see the two tests below).
				expect(fit.shouldSyncPath('.obsidian/plugins/fit-dev/data.json')).toBe(false);
			});

			it('forces format:"json" + scope:"subset" for own data.json', () => {
				const fit = new Fit(
					testSettings as FitSettings,
					makeLocalStore(),
					{} as unknown as Vault,
					'.obsidian/plugins/fit-dev'
				);
				const ownDataPath = '.obsidian/plugins/fit-dev/data.json';
				expect(fit.resolveSyncFormat(ownDataPath)).toBe('json');
				expect(fit.resolveScope(ownDataPath)).toBe('subset');
			});

			it('an explicit scope:"full" for own data.json resolves truthfully and is eligible for tracking (no independent backstop at this layer)', () => {
				const fit = new Fit(
					testSettings as FitSettings,
					makeLocalStore(),
					{} as unknown as Vault,
					'.obsidian/plugins/fit-dev'
				);
				const ownDataPath = '.obsidian/plugins/fit-dev/data.json';
				fit.localShas[ownDataPath] = 'some-sha' as BlobSha;
				// The denylist gates syncing, not tracking (docs/sync-logic.md § Path Filtering
				// and Safety) — bypasses the real config-rejection safety net
				// (readAndApplyFitAttributes, tested separately) by calling setFitAttributes
				// directly, to confirm eligibility itself provides no independent backstop.
				fit.setFitAttributes({ [ownDataPath]: { format: 'json', scope: 'full' } });
				expect(fit.resolveScope(ownDataPath)).toBe('full');
				expect(fit.isEligibleForTracking(ownDataPath)).toBe(true);
			});

			it('does not block other files under alternate install dir', () => {
				const fit = new Fit(
					testSettings as FitSettings,
					makeLocalStore(),
					{} as unknown as Vault,
					'.obsidian/plugins/fit-dev'
				);
				fit.localShas['.obsidian/plugins/fit-dev/config.json'] = 'some-sha' as BlobSha;
				fit.setFitAttributes({ '.obsidian/plugins/fit-dev/config.json': { format: 'text' } });
				expect(fit.shouldSyncPath('.obsidian/plugins/fit-dev/config.json')).toBe(true);
			});

			it('standard plugins/fit/data.json without pluginDir still gets the generic json+subset default, but with no path-specific denylist applied (ownDataPath unset)', () => {
				const fit = new Fit(
					testSettings as FitSettings,
					makeLocalStore(),
					{} as unknown as Vault
					// no pluginDir — ownDataPath stays null, so safeFieldDenylist(path) is null
					// for this path; nothing marks it as FIT's own data specifically.
				);
				fit.localShas['.obsidian/plugins/fit/data.json'] = 'some-sha' as BlobSha;
				// Diverted to the scope:"subset" lane by the ordinary json+.obsidian/ defaults,
				// not by any ownDataPath-specific handling. Only UNIVERSAL_SECRET_FIELD_DENYLIST
				// (pat, encryptionPassword) applies here — FIT_OWN_SETTINGS_DENYLIST's
				// identity/bookkeeping fields do NOT, since safeFieldDenylist(path) requires
				// path === ownDataPath (see util/protectedPaths.ts).
				expect(fit.shouldSyncPath('.obsidian/plugins/fit/data.json')).toBe(false);
				expect(fit.resolveSyncFormat('.obsidian/plugins/fit/data.json')).toBe('json');
			});

			it('does NOT block alternate dir data.json without pluginDir (gap closed by passing pluginDir)', () => {
				const fit = new Fit(
					testSettings as FitSettings,
					makeLocalStore(),
					{} as unknown as Vault
					// no pluginDir — simulates old construction path
				);
				fit.localShas['.obsidian/plugins/fit-dev/data.json'] = 'some-sha' as BlobSha;
				fit.setFitAttributes({ '.obsidian/plugins/fit-dev/data.json': { format: 'text' } });
				// Without pluginDir, fit-dev/data.json isn't hard-denylisted — would sync
				expect(fit.shouldSyncPath('.obsidian/plugins/fit-dev/data.json')).toBe(true);
			});
		});
	});

	describe('👻 Hidden file handling', () => {
		it('should not push local hidden file modifications to remote', async () => {
			// === SETUP: Initial synced state ===
			const fitSync = createFitSync();

			// === STEP 1: Create both hidden and normal files locally ===
			localVault.setFile('.hidden-file.md', 'Local hidden content');
			localVault.setFile('visible.md', 'Visible content');

			// === STEP 2: Sync - should only push visible file ===
			const mockNotice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice);

			// Verify: Only visible file was synced (hidden file silently ignored)
			expect(result).toEqual(expect.objectContaining({
				success: true,
				changeGroups: expect.arrayContaining([
					{
						heading: expect.stringContaining('Remote file updates'),
						changes: [expect.objectContaining({ path: 'visible.md', type: 'ADDED' })]
					}
				])
			}));

			// Verify: Remote does NOT have hidden file
			expect(Object.keys(remoteVault.getAllFilesAsRaw())).toEqual(['visible.md']);

			// Verify: LocalStores only track visible file
			expect(Object.keys(localStoreState.localShas)).toEqual(['visible.md']);
			expect(Object.keys(localStoreState.lastFetchedRemoteShas)).toEqual(['visible.md']);

			// === STEP 3: Modify hidden file locally ===
			localVault.setFile('.hidden-file.md', 'Updated hidden content');

			// === STEP 4: Sync again - hidden file modification should be ignored ===
			const mockNotice2 = createMockNotice();
			const result2 = await syncAndHandleResult(fitSync, mockNotice2);

			// Verify: No changes detected (hidden file ignored)
			expect(result2).toEqual(expect.objectContaining({
				success: true,
				changeGroups: [
					{heading: 'Local file updates:', changes: []},
					{heading: 'Remote file updates:', changes: []}
				]
			}));

			// Verify all notice messages (no file changes, just progress and success)
			expect(mockNotice2._calls).toEqual(expect.arrayContaining([
				{method: 'setMessage', args: ['Uploading local changes']},
				{method: 'setMessage', args: ['Writing remote changes to local']},
				{method: 'setMessage', args: ['Sync successful']}
			]));

			// Verify: Remote still only has visible file
			expect(Object.keys(remoteVault.getAllFilesAsRaw())).toEqual(['visible.md']);

			// Verify stat performance: No stats when no remote changes
			expect(localVault.getStatLog()).toEqual([]);
		});

		it('should save remote hidden file to _fit/ when local has different content (⚔️ conflict)', async () => {
			// === SETUP: Initial synced state with normal file ===
			localVault.setFile('normal.md', 'Normal content');
			await remoteVault.setFile('normal.md', 'Normal content');
			const remoteResult = await remoteVault.readFromSource();
			localStoreState = makeLocalStore({
				localShas: (await localVault.readFromSource()).state,
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha
			});
			const fitSync = createFitSync();

			// === STEP 1: Create hidden file locally (not tracked by LocalVault) ===
			// This simulates a hidden file that exists on disk but is not indexed by Obsidian
			localVault.setFile('.hidden-config.json', 'Local version');

			// === STEP 2: Another device pushes the same hidden file to remote ===
			await remoteVault.applyChanges([
				{ path: '.hidden-config.json', content: FileContent.fromPlainText('Remote version') }
			], []);

			// === STEP 3: Attempt sync - should succeed and save hidden file clash to _fit/ ===
			const mockNotice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice);

			// Verify: Sync succeeds with clash detected (hidden file treated as untracked conflict)
			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(mockNotice._calls).toContainEqual({
				method: 'setMessage',
				args: ['Synced with remote, unresolved conflicts written to _fit']
			});

			// Verify: Local vault wrote as clash
			expect(localVault.getAllFilesAsRaw()).toMatchObject({
				// Local hidden file NOT overwritten (kept local version)
				'.hidden-config.json': 'Local version',
				// Remote version saved to _fit/ directory
				'_fit/.hidden-config.json': 'Remote version',
			});

			// Verify: Remote still has the remote version
			expect(remoteVault.getFile('.hidden-config.json')).toBe('Remote version');

			// Verify: LocalStores updated with both files (issue #169 fix)
			// Hidden file IS now in localShas (SHA keyed by original path, not _fit/ path)
			expect(localStoreState.localShas).toMatchObject({
				'normal.md': expect.any(String),
				'.hidden-config.json': expect.any(String)
			});
			expect(localStoreState.lastFetchedRemoteShas).toMatchObject({
				'normal.md': expect.any(String),
				'.hidden-config.json': expect.any(String)
			});
		});

		it('should update directly after user accepts _fit/ version (#169)', async () => {
			// Test: Clash → User accepts _fit/ version → Next sync updates directly
			//
			// === SETUP: Start from empty state, then create clash ===
			localStoreState = makeLocalStore({
				localShas: {},
				lastFetchedRemoteShas: {},
				lastFetchedCommitSha: (await remoteVault.readFromSource()).commitSha
			});

			// Local has hidden file, remote adds same file with different content
			localVault.setFile('.hidden', 'Local content');
			await remoteVault.setFile('.hidden', 'Remote content v1');

			const fitSync = createFitSync();

			// === STEP 1: Sync - clashes to _fit/ and records baseline ===
			await syncAndHandleResult(fitSync, createMockNotice());

			expect(localVault.getAllFilesAsRaw()).toMatchObject({
				'.hidden': 'Local content', // Local version preserved
				'_fit/.hidden': 'Remote content v1' // Remote version saved to _fit/
			});
			expect(localStoreState.localShas['.hidden']).toBeDefined(); // Baseline recorded

			// === STEP 2: User accepts remote version and deletes _fit/ file ===
			localVault.setFile('.hidden', 'Remote content v1');
			await localVault.applyChanges([], ['_fit/.hidden']);

			// === STEP 3: Remote updates file ===
			await remoteVault.setFile('.hidden', 'Remote content v2');

			// === STEP 4: Sync - should update directly (local matches baseline) ===
			await syncAndHandleResult(fitSync, createMockNotice());

			expect(localVault.getAllFilesAsRaw()).toEqual({
				'.hidden': 'Remote content v2', // Updated directly, no new clash
				// Note: No _fit/.hidden file created
			});
		});

		it('should write remote hidden file directly when local unchanged from baseline (#169)', async () => {
			// === SETUP: Initial synced state (no hidden file yet) ===
			const initialContent = 'Initial config v1';
			localVault.setFile('normal.md', 'Normal content');
			await remoteVault.setFile('normal.md', 'Normal content');

			let remoteResult = await remoteVault.readFromSource();
			localStoreState = makeLocalStore({
				localShas: await localVault.readFromSource().then(r => r.state),
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha
			});
			const fitSync = createFitSync();

			// === STEP 1: Device A creates hidden file and syncs ===
			await remoteVault.setFile('.hidden-config.json', initialContent);

			// === STEP 2: Device B syncs - pulls hidden file ===
			// File doesn't exist locally, so written directly (not a clash)
			let mockNotice = createMockNotice();
			let result = await syncAndHandleResult(fitSync, mockNotice);
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// Verify: File was written directly
			expect(localVault.getAllFilesAsRaw()).toMatchObject({
				'.hidden-config.json': initialContent,
				'normal.md': 'Normal content'
			});
			// Baseline SHA now stored for future syncs
			expect(localStoreState.localShas).toHaveProperty('.hidden-config.json');

			// === STEP 3: Device A modifies hidden file and pushes ===
			const updatedContent = 'Updated config v2';
			await remoteVault.setFile('.hidden-config.json', updatedContent);

			// === STEP 4: Device B syncs again - local unchanged from baseline ===
			// Local file still has initial content (unchanged from baseline SHA)
			// Remote file has updated content
			// Expected: Apply remote changes directly (no clash) - this is the #169 fix!
			mockNotice = createMockNotice();
			result = await syncAndHandleResult(fitSync, mockNotice);

			// Verify: Sync succeeds and file was written directly (not to _fit/)
			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(localVault.getAllFilesAsRaw()).toMatchObject({
				'.hidden-config.json': updatedContent,
				'normal.md': 'Normal content'
			});
			// No second clash file created
			expect(localVault.getAllFilesAsRaw()).not.toHaveProperty('_fit/.hidden-config.json');

			// Verify: LocalStores updated with hidden file SHA (now includes hidden files in localShas)
			expect(localStoreState).toMatchObject({
				localShas: {
					'.hidden-config.json': expect.anything(),
				},
				lastFetchedRemoteShas: {
					'.hidden-config.json': expect.anything(),
					'normal.md': expect.anything(),
				},
			});
		});

		it('should write remote hidden files directly when no local version exists (#169)', async () => {
			// Test: Remote adds hidden file → written directly (not to _fit/)
			// Baseline SHA recorded in localShas for future comparison
			//
			// === SETUP: Initial synced state ===
			const fitSync = createFitSync();

			// === STEP 1: Remote has a hidden file ===
			await remoteVault.applyChanges([
				{
					path: '.hidden-config.json',
					content: FileContent.fromPlainText('Remote hidden content')
				},
				{ path: 'visible.md', content: FileContent.fromPlainText('Visible content') }
			], []);

			// === STEP 2: Sync - both files written directly ===
			const mockNotice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice);

			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'.hidden-config.json': 'Remote hidden content',  // Written directly (doesn't exist locally)
				'visible.md': 'Visible content'
			});

			// Verify: Baseline SHA recorded for hidden file (#169)
			expect(localStoreState).toMatchObject({
				localShas: {
					'.hidden-config.json': expect.any(String),  // NEW: Baseline recorded for direct write
					'visible.md': expect.any(String)
				},
				lastFetchedRemoteShas: {
					'.hidden-config.json': expect.any(String),
					'visible.md': expect.any(String)
				}
			});
		});
	});

	describe('🚨 Data loss prevention (safety nets for bugs/migrations)', () => {
		it('should never overwrite local file when remote MODIFIED but file missing from localShas', async () => {
			// === CRITICAL DATA LOSS SCENARIO ===
			// This simulates TWO dangerous scenarios:
			//
			// SCENARIO 1 (future risk): Future plugin version adds full hidden file tracking via DataAdapter.
			//   - shouldTrackState() returns true for hidden files
			//   - But during version upgrade, localShas doesn't have the file yet (not in baseline)
			//   - Remote has modifications to the hidden file
			//   - Plugin thinks file is tracked but has no SHA to compare against
			//   - Could blindly overwrite local file with remote version → DATA LOSS
			//
			// SCENARIO 2 (current risk): Bug where we misunderstand Obsidian's Vault API contract.
			//   - We think a path type is trackable and call shouldTrackState(path) → true
			//   - But Vault API actually filters/hides it, so it never appears in localShas
			//   - Remote has modifications to the file
			//   - Same result: no SHA to compare, blind overwrite → DATA LOSS
			//
			// PROTECTION REQUIRED: Before overwriting local file, verify it doesn't exist
			// using vault.adapter.exists() (bypasses Vault API filtering, sees ALL files).

			// === SETUP: Simulate state mismatch ===
			// Remote has a hidden file (exists in lastFetchedRemoteShas)
			localStoreState.lastFetchedRemoteShas = {
				'.env': 'fake-sha-for-old-remote-value' as BlobSha
			};
			localStoreState.localShas = {}; // File NOT in localShas (not tracked during scan)

			// Local vault has the file with user modifications (exists on filesystem)
			localVault.setFile('.env', 'API_KEY=local-secret-data');

			// Remote now has a different version
			await remoteVault.applyChanges([
				{ path: '.env', content: FileContent.fromPlainText('API_KEY=new-remote-value') }
			], []);

			// === CRITICAL TEST ===
			// Current behavior: shouldTrackState('.env') → false (filters hidden files)
			// This test simulates: shouldTrackState('.env') → true (future support OR bug)
			//
			// We can't easily override shouldTrackState without modifying production code,
			// but we can verify current protection works, which would also protect the
			// simulated scenarios.
			//
			// The key protection is: FitSync.applyRemoteChanges() checks shouldTrackState()
			// before applying remote changes. If shouldTrackState returns false, it treats
			// as a clash and saves to _fit/ instead of overwriting.

			const fitSync = createFitSync();
			const mockNotice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice);

			// Verify: Sync succeeded
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// Verify: remote changes saved to _fit
			expect(localVault.getAllFilesAsRaw()).toMatchObject({
				// ✅ CRITICAL: Local file MUST still have user's modifications (not blindly overwritten)
				'.env': 'API_KEY=local-secret-data',
				// ✅ CRITICAL: Remote version should be saved to _fit/ as a clash
				// (Because shouldTrackState filters it, pull logic treats as untracked → clash)
				'_fit/.env': 'API_KEY=new-remote-value'
			});

			// Verify: Remote file unchanged
			expect(remoteVault.getFile('.env')).toBe('API_KEY=new-remote-value');

			// Verify: SHA keyed by original path ".env", NOT "_fit/.env" (issue #169)
			// This enables proper change detection on subsequent syncs
			const expectedSha = await LocalVault.fileSha1('.env', FileContent.fromPlainText('API_KEY=new-remote-value'));
			expect(localStoreState.localShas).toEqual({
				'.env': expectedSha,
				// Must NOT have '_fit/.env'
			});

			// NOTE: Current protection works because shouldTrackState correctly returns false
			// for hidden files, triggering the clash detection logic in FitSync.applyRemoteChanges().
			//
			// However, the DANGEROUS scenarios (future hidden file tracking OR API misunderstanding)
			// where shouldTrackState returns TRUE but file is not in localShas would BYPASS this protection.
			// In those cases, FitSync.applyRemoteChanges() would think the file is trackable,
			// see it's not in localShas, and blindly overwrite local file with remote version.
			//
			// REQUIRED ADDITIONAL PROTECTION:
			// Before applying remote changes in FitSync.applyRemoteChanges():
			//   if (change.type === 'MODIFIED' && !localShas.hasOwnProperty(path)) {
			//     // File MODIFIED remotely but not in localShas - could be version migration issue
			//     const exists = await vault.adapter.exists(path);
			//     if (exists) {
			//       fitLogger.log('[FitSync] File exists locally but not in localShas - treating as clash');
			//       // Save to _fit/ instead of overwriting
			//       return false; // Skip overwrite
			//     }
			//   }
			//
			// This test currently verifies the CURRENT protection works. Once ADDITIONAL protection
			// is implemented, this test would also verify it prevents data loss in the dangerous scenarios.
		});

		it('should never delete local file when remote deleted but file missing from localShas', async () => {
			// Scenario: Hidden file exists locally, gets deleted from remote
			// Expected: Local file preserved (not deleted) because we can't verify it's safe to delete
			// This prevents data loss when a file isn't tracked in localShas

			// === SETUP: Initial synced state with hidden file ===
			const hiddenFileContent = 'important local config';
			localVault.setFile('.gitignore', hiddenFileContent);
			localVault.setFile('README.md', 'readme v1');

			remoteVault.setFile('.gitignore', 'remote version');
			remoteVault.setFile('README.md', 'readme v1');

			const { state: initialRemoteState } = await remoteVault.readFromSource();
			const { state: initialLocalState } = await localVault.readFromSource();
			localStoreState = makeLocalStore({
				// localShas: .gitignore NOT tracked (hidden file)
				localShas: {
					'README.md': initialLocalState['README.md']
				},
				// lastFetchedRemoteShas: .gitignore IS tracked (asymmetric)
				lastFetchedRemoteShas: {
					'.gitignore': initialRemoteState['.gitignore'],
					'README.md': initialRemoteState['README.md']
				},
				lastFetchedCommitSha: remoteVault.getCommitSha()
			});

			// === STEP 1: Remote deletes .gitignore ===
			await remoteVault.applyChanges(
				[],
				['.gitignore']);

			// === STEP 2: Sync (pull) ===
			const fitSync = createFitSync();
			const mockNotice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice);

			// === VERIFY: Sync succeeded ===
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// === VERIFY: Local .gitignore NOT deleted (safety - can't verify it's safe) ===
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'.gitignore': hiddenFileContent,  // Preserved (untracked, deletion skipped)
				'README.md': 'readme v1'          // Unchanged
			});

			// === VERIFY: Remote state updated ===
			expect(remoteVault.getFile('.gitignore')).toBeUndefined();
		});

		it('given a tracked file edited locally and deleted remotely, should push the local edit back instead of leaving the paths diverged', async () => {
			// Scenario matrix row "ordinary vault path, local edited, remote deleted".
			localVault.setFile('note.md', 'v1');
			remoteVault.setFile('note.md', 'v1');
			const { state: initialLocalState } = await localVault.readFromSource();
			const { state: initialRemoteState } = await remoteVault.readFromSource();
			localStoreState = makeLocalStore({
				localShas: initialLocalState,
				lastFetchedRemoteShas: initialRemoteState,
				lastFetchedCommitSha: remoteVault.getCommitSha()
			});

			localVault.setFile('note.md', 'v2 edited locally');
			await remoteVault.applyChanges([], ['note.md']);

			const fitSync = createFitSync();
			const result = await syncAndHandleResult(fitSync, createMockNotice());

			// The notice says the remote deletion was undone, not just that a file was uploaded (#474).
			expect(result).toEqual(expect.objectContaining({
				success: true,
				changeGroups: [
					{ heading: 'Local file updates:', changes: [] },
					{ heading: 'Remote file updates:', changes: [{ path: 'note.md', type: 'MODIFIED', note: REMOTE_DELETION_UNDONE_NOTE }] },
				],
			}));
			expect(localVault.getAllFilesAsRaw()).toEqual({ 'note.md': 'v2 edited locally' });
			expect(remoteVault.getAllFilesAsRaw()).toEqual({ 'note.md': 'v2 edited locally' });
			expect(localStoreState.pendingClashes).toEqual([]);

			// Both sides now agree, so a later sync has nothing to do.
			await syncAndHandleResult(createFitSync(), createMockNotice());
			expect(localVault.getAllFilesAsRaw()).toEqual({ 'note.md': 'v2 edited locally' });
			expect(remoteVault.getAllFilesAsRaw()).toEqual({ 'note.md': 'v2 edited locally' });
		});

		it('should treat remote file as new when missing from lastFetchedRemoteSha cache', async () => {
			// Scenario: File exists on remote but wasn't in lastFetchedRemoteSha due to tracking bug
			// Then a DIFFERENT file changes remotely, triggering a sync
			// The previously-missed file now appears as "newly created" remotely but conflicts with existing local version
			// Expected: Should detect conflict and save remote version to _fit/

			// === SETUP: File exists remotely but not tracked in cache ===
			const localGitignoreContent = 'local-version';
			const remoteGitignoreContent = 'remote-version';

			// Local: .gitignore exists but not tracked
			localVault.setFile('.gitignore', localGitignoreContent);
			localVault.setFile('README.md', 'readme v1');

			// Remote: .gitignore and README.md exist
			remoteVault.setFile('.gitignore', remoteGitignoreContent);
			remoteVault.setFile('README.md', 'readme v1');

			// Simulate state where README.md is tracked but .gitignore is missing from cache
			// This represents old buggy behavior where hidden files weren't indexed
			const { state: initialRemoteState } = await remoteVault.readFromSource();
			const { state: initialLocalState } = await localVault.readFromSource();
			localStoreState = makeLocalStore({
				localShas: {
					// README.md IS tracked locally (so it won't appear as "ADDED")
					'README.md': initialLocalState['README.md']
				},
				lastFetchedRemoteShas: {
					// BUG: .gitignore is missing even though it exists in the commit
					'README.md': initialRemoteState['README.md']
					// '.gitignore' is missing from cache
				},
				lastFetchedCommitSha: remoteVault.getCommitSha()
			});

			// === STEP 1: Remote modifies README.md (triggers sync) ===
			// This also causes us to re-scan remote and discover .gitignore
			await remoteVault.applyChanges(
				[{ path: 'README.md', content: FileContent.fromPlainText('readme v2') }],
				[]);

			// === STEP 2: Sync (pull) ===
			const fitSync = createFitSync();
			const mockNotice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice);

			// === VERIFY: Sync succeeded ===
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// === VERIFY: Final local vault state ===
			expect(localVault.getAllFilesAsRaw()).toMatchObject({
				// Local .gitignore preserved (conflict - remote ADDED, local exists with different content)
				'.gitignore': localGitignoreContent,
				// README.md updated (was tracked, remote changed, no conflict)
				'README.md': 'readme v2',
				// Remote .gitignore version saved to _fit/ (conflict resolution)
				'_fit/.gitignore': remoteGitignoreContent
			});

			// Verify stat performance: README.md already in localShas (no stat), .gitignore not in localShas (needs stat)
			// Note: .gitignore gets stat checked because it's not in localShas (was missing from cache)
			const statLog = localVault.getStatLog();
			// Should not stat README.md (already tracked in localShas)
			expect(statLog).not.toContain('README.md');
		});

		it('should save remote file to _fit/ when stat fails to check local existence (addition)', async () => {
			// Hidden files aren't in localShas but DO pass shouldSyncPath(), so we stat() them.
			// If stat() fails, conservatively treat file as "may exist" → save to _fit/.

			// === SETUP: Empty initial state ===
			const fitSync = createFitSync();

			// === STEP 1: Remote adds a hidden file ===
			remoteVault.setFile('.envrc', 'export PATH=$PWD/bin:$PATH');

			// === STEP 2: Simulate stat() failing for this path ===
			const statError = new Error('EACCES: permission denied');
			// When stat is called for '.envrc', it should throw an error
			localVault.seedFailureScenario('stat', statError);

			// === STEP 3: Sync (pull) ===
			const mockNotice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice);

			// === VERIFY: Sync succeeded (didn't crash on stat error) ===
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// === VERIFY: File saved to _fit/ (conservative fallback) ===
			expect(localVault.getAllFilesAsRaw()).toMatchObject({
				// File should be in _fit/ because we couldn't verify it doesn't exist
				'_fit/.envrc': 'export PATH=$PWD/bin:$PATH'
				// .envrc is NOT written directly (could be overwriting existing file)
			});

			// Verify consolidated stat failure logging
			expectLoggerCalledWith(
				'[FitSync] Couldn\'t check if some paths exist locally - conservatively treating as clash',
				{
					error: statError,
					filesMovedToFit: ['.envrc']
				}
			);

			// === VERIFY: File is reported as conflict (not just silently saved) ===
			expect(result).toMatchObject({
				clash: expect.arrayContaining([
					expect.objectContaining({
						path: '.envrc',
						localState: 'untracked',
						remoteOp: 'ADDED'
					})
				])
			});

			// === VERIFY: All notice messages (progress + conflict detection + status) ===
			expect(mockNotice._calls).toEqual([
				{method: 'setMessage', args: ['Checking for changes...']},
				{method: 'setMessage', args: ['Uploading local changes']},
				{method: 'setMessage', args: ['Change conflicts detected']},
				{method: 'setMessage', args: ['Synced with remote, unresolved conflicts written to _fit']}
			]);
		});

		it('should skip deletion when stat fails to check local existence (deletion)', async () => {
			// If stat() fails, deletion is skipped. Main observable difference is in logging
			// (logs consolidated stat failure rather than "already deleted").

			const fitSync = createFitSync();

			// Remote has a hidden file initially
			await remoteVault.setFile('.editorconfig', '# Config\n');
			await syncAndHandleResult(fitSync, createMockNotice());

			// Remote deletes the hidden file
			await remoteVault.applyChanges([], ['.editorconfig']);

			// Simulate stat() failing
			const statError = new Error('EIO: input/output error');
			localVault.seedFailureScenario('stat', statError);

			// Sync (pull)
			const mockNotice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice);

			// Verify sync succeeded (didn't crash on stat error)
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// Verify deletion was skipped (file still exists from first sync)
			expect(localVault.getAllFilesAsRaw()).toMatchObject({
				'.editorconfig': '# Config\n'
			});

			// Verify consolidated stat failure logging
			expectLoggerCalledWith(
				'[FitSync] Couldn\'t check if some paths exist locally - conservatively treating as clash',
				{
					error: statError,
					deletionsSkipped: ['.editorconfig'] // Untracked files with baselines are protected from deletion
				}
			);
		});

		it('should report file as conflict when saved to _fit/ for any safety reason', async () => {
			// This test verifies the fix: ANY file written to _fit/ should be reported as a conflict.
			// We use a dual-sided change scenario (both local and remote MODIFIED) which writes to _fit/.

			// === SETUP: Both sides have same file with different content ===
			const fitSync = createFitSync();
			localVault.setFile('document.md', 'Local version\n');
			remoteVault.setFile('document.md', 'Remote version\n');

			// === STEP 1: Initial sync - establishes baseline ===
			await syncAndHandleResult(fitSync, createMockNotice());

			// === STEP 2: Both sides modify the file ===
			localVault.setFile('document.md', 'Local version - edited\n');
			remoteVault.setFile('document.md', 'Remote version - edited\n');

			// === STEP 3: Sync (conflict) ===
			const mockNotice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice);

			// === VERIFY: Sync succeeded ===
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// === VERIFY: Remote version saved to _fit/ (local file unchanged) ===
			expect(localVault.getAllFilesAsRaw()).toMatchObject({
				'document.md': 'Local version - edited\n',  // Local file untouched
				'_fit/document.md': 'Remote version - edited\n'  // Remote version in conflict directory
			});

			// === VERIFY: File is reported as conflict (this is the key fix!) ===
			expect(result).toMatchObject({
				clash: expect.arrayContaining([
					expect.objectContaining({
						path: 'document.md',
						localState: 'pending',
						remoteOp: 'MODIFIED'
					})
				])
			});

			// === VERIFY: All notice messages (progress + conflict detection + status) ===
			expect(mockNotice._calls).toEqual([
				{method: 'setMessage', args: ['Checking for changes...']},
				{method: 'setMessage', args: ['Uploading local changes']},
				{method: 'setMessage', args: ['Change conflicts detected']},
				{method: 'setMessage', args: ['Synced with remote, unresolved conflicts written to _fit']}
			]);
		});

		describe('clash lifecycle: pending resolution across multiple syncs', () => {
			// State machine for files written to _fit/ — the "pending clash" state.
			// See docs/sync-logic.md "Conflict Resolution" for the full decision tree.
			//
			// When a clash is written to _fit/, the file enters a pending state:
			//   - localShas entry is REMOVED (baseline invalidated; downgrade-safe since a
			//     missing entry is a false-positive re-push, not a silent data loss)
			//   - pendingClashes tracks the path until the user resolves it
			//
			// A pending clash is resolved when _fit/{path} is deleted OR its content
			// matches local. Resolution scenarios:
			//   A. Remote changes again while pending → _fit/ updated, local NOT overwritten
			//   B. User edits to a merged version, deletes _fit/ → merged version pushed
			//   C. User deletes _fit/ (keeps local unchanged) → local pushed to remote
			//   D. User deletes both local and _fit/ → deletion pushed to remote
			//   E. User edits either copy until they match → treated as resolved (parameterized)

			async function setupClash(fitSync: FitSync) {
				// Establish a clean baseline: pre-load localStoreState with the synced SHA
				// values so the next sync sees 'doc.md' as already in sync (no changes).
				// Without this, empty caches would detect ADDED+ADDED (a false-positive clash)
				// instead of the intended MODIFIED+MODIFIED scenario.
				localVault.setFile('doc.md', 'original\n');
				remoteVault.setFile('doc.md', 'original\n');
				const remoteResult = await remoteVault.readFromSource();
				const localResult = await localVault.readFromSource();
				fitSync.fit.loadLocalStore(makeLocalStore({
					localShas: localResult.state,
					lastFetchedRemoteShas: remoteResult.state,
					lastFetchedCommitSha: remoteResult.commitSha,
				}));

				// Both sides modify doc.md concurrently
				localVault.setFile('doc.md', 'local edits\n');
				remoteVault.setFile('doc.md', 'remote edits\n');

				// Sync: MODIFIED+MODIFIED clash detected, remote version written to _fit/doc.md
				const result = await syncAndHandleResult(fitSync, createMockNotice());
				expect(result).toMatchObject({ success: true, clash: expect.arrayContaining([expect.objectContaining({ path: 'doc.md' })]) });
				expect(localVault.getAllFilesAsRaw()).toMatchObject({
					'doc.md': 'local edits\n',
					'_fit/doc.md': 'remote edits\n',
				});
			}

			it('A: remote changes again while clash is pending — _fit/ updated, local NOT overwritten', async () => {
				const fitSync = createFitSync();
				await setupClash(fitSync);

				remoteVault.setFile('doc.md', 'remote edits v2\n');

				const result = await syncAndHandleResult(fitSync, createMockNotice());
				expect(result).toMatchObject({ success: true });

				const files = localVault.getAllFilesAsRaw();
				expect(files['doc.md']).toBe('local edits\n');
				expect(files['_fit/doc.md']).toBe('remote edits v2\n');
				expect(remoteVault.getAllFilesAsRaw()['doc.md']).toBe('remote edits v2\n');
			});

			it('B: user resolves by editing to merged version — merged version pushed', async () => {
				const fitSync = createFitSync();
				await setupClash(fitSync);

				localVault.setFile('doc.md', 'merged content\n');
				localVault.deleteFile('_fit/doc.md');

				const result = await syncAndHandleResult(fitSync, createMockNotice());
				expect(result).toMatchObject({ success: true, clash: [] });
				expect(remoteVault.getAllFilesAsRaw()['doc.md']).toBe('merged content\n');
				expect(localVault.getAllFilesAsRaw()).not.toHaveProperty('_fit/doc.md');
			});

			it('C: user resolves by deleting _fit/ (keeping local unchanged) — local pushed to remote', async () => {
				const fitSync = createFitSync();
				await setupClash(fitSync);

				localVault.deleteFile('_fit/doc.md');

				const result = await syncAndHandleResult(fitSync, createMockNotice());
				expect(result).toMatchObject({ success: true, clash: [] });
				expect(remoteVault.getAllFilesAsRaw()['doc.md']).toBe('local edits\n');
			});

			it('D: user deletes both local file and _fit/ — deletion pushed to remote', async () => {
				const fitSync = createFitSync();
				await setupClash(fitSync);

				localVault.deleteFile('doc.md');
				localVault.deleteFile('_fit/doc.md');

				const result = await syncAndHandleResult(fitSync, createMockNotice());
				expect(result).toMatchObject({ success: true, clash: [] });
				expect(remoteVault.getAllFilesAsRaw()).not.toHaveProperty('doc.md');
			});

			it.each([
				{
					name: 'user edits _fit/ to match local (endorsing local version)',
					setup: (lv: FakeLocalVault) => { lv.setFile('_fit/doc.md', 'local edits\n'); },
					expectedRemote: 'local edits\n',
				},
				{
					name: 'user edits local to match _fit/ (endorsing remote version)',
					setup: (lv: FakeLocalVault) => { lv.setFile('doc.md', 'remote edits\n'); },
					expectedRemote: 'remote edits\n',
				},
			])('E: $name — treated as resolved, correct version synced', async ({ setup, expectedRemote }) => {
				const fitSync = createFitSync();
				await setupClash(fitSync);
				// After clash: local='local edits\n', _fit/='remote edits\n', remote='remote edits\n'

				setup(localVault);

				// Non-discrepant _fit/ = resolved. Push whichever version is now canonical.
				const result = await syncAndHandleResult(fitSync, createMockNotice());
				expect(result).toMatchObject({ success: true, clash: [] });
				expect(remoteVault.getAllFilesAsRaw()['doc.md']).toBe(expectedRemote);
				expect(localVault.getAllFilesAsRaw()).not.toHaveProperty('_fit/doc.md');
			});

			it('F: user ignores clash and syncs again — clash reported on every sync until resolved', async () => {
				const fitSync = createFitSync();
				await setupClash(fitSync);
				// After clash: doc.md='local edits\n', _fit/doc.md='remote edits\n', no remote changes

				// Sync without resolving anything
				const result = await syncAndHandleResult(fitSync, createMockNotice());

				// Must still report the pending clash so the user is reminded, even though
				// remote hasn't changed and no local operations are performed.
				expect(result).toMatchObject({
					success: true,
					clash: expect.arrayContaining([expect.objectContaining({ path: 'doc.md', localState: 'pending' })]),
				});
				// Local and remote must be unchanged
				expect(localVault.getAllFilesAsRaw()).toMatchObject({
					'doc.md': 'local edits\n',
					'_fit/doc.md': 'remote edits\n',
				});
				expect(remoteVault.getAllFilesAsRaw()['doc.md']).toBe('remote edits\n');
			});

			it('G: multiple pending syncs never re-include the path in localShas (prevents silent remote pull)', async () => {
				// Regression guard: Phase 0 must keep the pending path out of localShas across
				// consecutive syncs. If localShas re-includes the pending path with the LOCAL sha,
				// the next sync sees remote-sha ≠ stored-sha → treats it as a safeRemote change
				// → pulls and silently overwrites local edits.
				const fitSync = createFitSync();
				await setupClash(fitSync);

				for (let i = 0; i < 3; i++) {
					await syncAndHandleResult(fitSync, createMockNotice());
					expect(localStoreState.localShas).not.toHaveProperty('doc.md');
					expect(localStoreState.pendingClashes).toContain('doc.md');
				}

				// Remote must never have received the local edits
				expect(remoteVault.getAllFilesAsRaw()['doc.md']).toBe('remote edits\n');
				expect(localVault.getAllFilesAsRaw()['doc.md']).toBe('local edits\n');
			});

			it('H: pendingClashes survive simulated plugin reload (re-init from saved state)', async () => {
				// Regression guard: pendingClashes must be included in the state saved by
				// saveLocalStoreCallback and correctly restored when FitSync is re-initialized
				// (analogous to plugin unload/reload between syncs).
				const fitSync = createFitSync();
				await setupClash(fitSync);

				expect(localStoreState.pendingClashes).toContain('doc.md');
				expect(localStoreState.localShas).not.toHaveProperty('doc.md');

				// Simulate plugin reload: new FitSync initialized from the saved localStoreState
				const reloadedFitSync = createFitSync();

				const result = await syncAndHandleResult(reloadedFitSync, createMockNotice());

				// Phase 0 must run and surface the clash — not silently clear it
				expect(result).toMatchObject({
					success: true,
					clash: expect.arrayContaining([expect.objectContaining({ path: 'doc.md', localState: 'pending' })]),
				});
				expect(localVault.getAllFilesAsRaw()['doc.md']).toBe('local edits\n');
				expect(remoteVault.getAllFilesAsRaw()['doc.md']).toBe('remote edits\n');
			});

			async function setupDeleteModifyClash(fitSync: FitSync) {
				// Establish a clean baseline, then delete locally while remote edits concurrently.
				localVault.setFile('doc.md', 'original\n');
				remoteVault.setFile('doc.md', 'original\n');
				const remoteResult = await remoteVault.readFromSource();
				const localResult = await localVault.readFromSource();
				fitSync.fit.loadLocalStore(makeLocalStore({
					localShas: localResult.state,
					lastFetchedRemoteShas: remoteResult.state,
					lastFetchedCommitSha: remoteResult.commitSha,
				}));

				localVault.deleteFile('doc.md');
				remoteVault.setFile('doc.md', 'remote edits\n');

				// Sync: delete/modify clash detected, remote version written to _fit/doc.md.
				// Local stays absent (nothing to write for a deletion side of a clash).
				const result = await syncAndHandleResult(fitSync, createMockNotice());
				expect(result).toEqual(expect.objectContaining({
					success: true,
					clash: expect.arrayContaining([expect.objectContaining({ path: 'doc.md' })]),
				}));
				expect(localVault.getAllFilesAsRaw()).toEqual({
					'_fit/doc.md': 'remote edits\n', // Clash copy holding remote content
					// 'doc.md' absent — local side of the clash stays deleted
				});
			}

			it('I: delete/modify clash left untouched — next sync must NOT push the deletion or clear the pending clash (#283)', async () => {
				// Regression guard: a delete/modify clash's own creation state (local absent,
				// _fit/ present with remote content) must not be mistaken by Phase 0 for "user
				// deleted local to resolve the clash" on the very next sync with zero user action.
				const fitSync = createFitSync();
				await setupDeleteModifyClash(fitSync);

				const result = await syncAndHandleResult(fitSync, createMockNotice());

				expect(result).toEqual(expect.objectContaining({
					success: true,
					clash: expect.arrayContaining([expect.objectContaining({ path: 'doc.md', localState: 'pending' })]),
				}));
				expect(localVault.getAllFilesAsRaw()).toEqual({
					'_fit/doc.md': 'remote edits\n', // Pending clash copy must survive, still the only record of the clash
					// 'doc.md' absent — deletion must NOT have been pushed
				});
				// Deletion must NOT have been pushed to remote either.
				expect(remoteVault.getAllFilesAsRaw()).toHaveProperty('doc.md');
			});
		});

		it('must NOT delete remote files when tracking capabilities removed (version migration safety)', async () => {
			// Scenario: Plugin version changes filtering rules (e.g., starts ignoring certain file types)
			// Expected: Deletion NOT pushed to remote (file exists on filesystem but filtered from scan)

			const hiddenFileContent = 'hidden content';
			localVault.setFile('.hidden', hiddenFileContent);
			remoteVault.setFile('.hidden', hiddenFileContent);

			// Simulate v1 tracking the file (before filtering rule change)
			const originalShouldTrackState = localVault.shouldTrackState.bind(localVault);
			localVault.shouldTrackState = () => true; // v1: track all files

			const initialRemoteState = await remoteVault.readFromSource();
			const initialLocalState = await localVault.readFromSource();

			localStoreState = makeLocalStore({
				localShas: {
					'.hidden': initialLocalState.state['.hidden']
				},
				lastFetchedRemoteShas: {
					'.hidden': initialRemoteState.state['.hidden']
				},
				lastFetchedCommitSha: remoteVault.getCommitSha()
			});

			// Simulate v2: filtering rule changed (now excludes hidden files)
			localVault.shouldTrackState = originalShouldTrackState;

			// Sync after filtering rule change
			const fitSync = createFitSync();
			const mockNotice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice);

			expect(result).toEqual(expect.objectContaining({success: true}));

			// File should still exist locally (not deleted)
			expect(localVault.getAllFilesAsRaw()).toMatchObject({'.hidden': hiddenFileContent});

			// File should NOT be deleted from remote (safeguard prevents data loss)
			expect(remoteVault.getFile('.hidden')).toBe(hiddenFileContent);

			// localShas should exclude .hidden (new filtering rules)
			expect(localStoreState.localShas).not.toHaveProperty('.hidden');
		});
	});

	describe('Logger', () => {
		it('should log to console but not write to file when logging is disabled (default)', async () => {
			// Ensure logging is disabled (default state)
			fitLogger.setEnabled(false);

			const fitSync = createFitSync();
			localVault.setFile('test.md', 'content');

			const mockNotice = createMockNotice();
			await syncAndHandleResult(fitSync, mockNotice);

			// Verify: Console.log was called (fitLogger.log always logs to console)
			expect(consoleLogSpy).toHaveBeenCalled();

			// Verify: fitLogger.log was called
			expect(fitLoggerLogSpy).toHaveBeenCalled();

			// Verify: flushToFile was NOT scheduled (logging disabled)
			// Wait a bit to ensure any debounced flush would have been called
			await new Promise(resolve => setTimeout(resolve, 150));
			expect(fitLoggerFlushSpy).not.toHaveBeenCalled();
		});

		it('should write to file when logging is enabled', async () => {
			// Enable logging
			fitLogger.setEnabled(true);
			// Mock vault adapter for file operations
			const mockVault = {
				adapter: {
					exists: vi.fn().mockResolvedValue(false),
					read: vi.fn().mockResolvedValue(null),
					append: vi.fn().mockResolvedValue(undefined),
					rename: vi.fn().mockResolvedValue(undefined)
				}
			};
			fitLogger.configure(mockVault as any, '.obsidian/plugins/fit');

			const fitSync = createFitSync();
			localVault.setFile('test.md', 'content');

			const mockNotice = createMockNotice();
			await syncAndHandleResult(fitSync, mockNotice);

			// Verify: Console.log was called
			expect(consoleLogSpy).toHaveBeenCalled();

			// Verify: fitLogger.log was called
			expect(fitLoggerLogSpy).toHaveBeenCalled();

			// Verify: flushToFile was called (logging enabled)
			// Wait for debounced flush (100ms + buffer)
			await new Promise(resolve => setTimeout(resolve, 150));
			expect(fitLoggerFlushSpy).toHaveBeenCalled();

			// Verify: vault.adapter.append was called with log file path
			expect(mockVault.adapter.append).toHaveBeenCalledWith(
				'.obsidian/plugins/fit/debug.log',
				expect.stringContaining('[FitSync]')
			);
		});
	});

	describe('Error Handling', () => {
		it('should handle network errors with user-friendly message', async () => {
			// Arrange
			const fitSync = createFitSync();
			localVault.setFile('test.md', 'content');
			const networkError = VaultError.network("Couldn't reach GitHub API");
			remoteVault.setFailure(networkError);

			const mockNotice = createMockNotice();

			// Act
			await syncAndHandleResult(fitSync, mockNotice);

			// Assert - Verify user-friendly error message
			expect(mockNotice._calls).toEqual([
				{ method: 'setMessage', args: ['Checking for changes...'] },
				{ method: 'setMessage', args: [
					"Sync failed: Couldn't reach GitHub API. Please check your internet connection.",
					true
				]}
			]);

			// Verify: failure itself is explicitly logged, not just earlier in-flight steps
			expectLoggerCalledWith('❌ [FitSync] Sync failed', {
				errorType: 'network',
				message: "Couldn't reach GitHub API",
			});
			expect(consoleLogSpy).toHaveBeenCalled();
		});

		it('should handle authentication errors with user-friendly message', async () => {
			// Arrange
			const fitSync = createFitSync();
			localVault.setFile('test.md', 'content');
			const authError = VaultError.authentication('Bad credentials');
			remoteVault.setFailure(authError);

			const mockNotice = createMockNotice();

			// Act
			await syncAndHandleResult(fitSync, mockNotice);

			// Assert - Verify user-friendly error message
			expect(mockNotice._calls).toEqual([
				{ method: 'setMessage', args: ['Checking for changes...'] },
				{ method: 'setMessage', args: [
					"Sync failed: Bad credentials. Check your GitHub personal access token.",
					true
				]}
			]);
		});

		it.each([
			{
				name: 'rate-limited 403',
				error: VaultError.authentication('API rate limit exceeded', {
					authSubtype: 'rate_limited',
					rateLimitResetAt: new Date('2026-01-01T00:00:00Z').getTime(),
				}),
				expectedMessage:
					`Sync failed: API rate limit exceeded. Try again after ${new Date('2026-01-01T00:00:00Z').toLocaleTimeString()}.`,
			},
			{
				name: 'org SSO enforcement',
				error: VaultError.authentication('Resource protected by organization SAML enforcement', {
					authSubtype: 'sso_required',
					ssoUrl: 'https://github.com/orgs/acme/sso?authorization_request=abc123',
				}),
				expectedMessage:
					'Sync failed: Resource protected by organization SAML enforcement. Authorize your token for SSO, then try again.',
			},
		])('should not blame the token for $name', async ({ error, expectedMessage }) => {
			// Arrange
			const fitSync = createFitSync();
			localVault.setFile('test.md', 'content');
			remoteVault.setFailure(error);

			const mockNotice = createMockNotice();

			// Act
			await syncAndHandleResult(fitSync, mockNotice);

			// Assert - subtype-specific message replaces the generic "check your token" wording
			expect(mockNotice._calls).toEqual([
				{ method: 'setMessage', args: ['Checking for changes...'] },
				{ method: 'setMessage', args: [expectedMessage, true] }
			]);
		});

		it('should handle remote not found errors with user-friendly message', async () => {
			// Arrange
			const fitSync = createFitSync();
			localVault.setFile('test.md', 'content');
			const notFoundError = VaultError.remoteNotFound("Repository 'owner/repo' not found");
			remoteVault.setFailure(notFoundError);

			const mockNotice = createMockNotice();

			// Act
			await syncAndHandleResult(fitSync, mockNotice);

			// Assert - Verify user-friendly error message
			expect(mockNotice._calls).toEqual([
				{ method: 'setMessage', args: ['Checking for changes...'] },
				{ method: 'setMessage', args: [
					"Sync failed: Repository 'owner/repo' not found. Check your repo and branch settings.",
					true
				]}
			]);
		});

		it('should handle filesystem errors with user-friendly message', async () => {
			// Arrange - simulate a pull scenario where applying changes fails
			const fitSync = createFitSync();
			remoteVault.setFile('test.md', 'remote content');

			// Make localVault.applyChanges throw a filesystem error
			const fsError = new Error("EACCES: permission denied, write 'test.md'");
			localVault.seedFailureScenario('read', fsError);

			const mockNotice = createMockNotice();

			// Act
			await syncAndHandleResult(fitSync, mockNotice);

			// Assert - Verify user-friendly error message
			expect(mockNotice._calls).toEqual([
				{ method: 'setMessage', args: ['Checking for changes...'] },
				{ method: 'setMessage', args: [
					"Sync failed: File system error: EACCES: permission denied, write 'test.md'",
					true
				]}
			]);
		});

		it('should return already-syncing error when concurrent sync attempted', async () => {
			// Arrange
			const fitSync = createFitSync();
			localVault.setFile('test.md', 'content');
			remoteVault.setFile('test.md', 'content');

			// Create two mock notices for concurrent syncs
			const mockNotice1 = createMockNotice();
			const mockNotice2 = createMockNotice();

			// Act - Start first sync but don't await it yet
			const sync1Promise = fitSync.sync(mockNotice1 as any);

			// Immediately try to start second sync while first is still running
			const sync2Result = await fitSync.sync(mockNotice2 as any);

			// Wait for first sync to complete
			const sync1Result = await sync1Promise;

			// Assert - First sync should succeed
			expect(sync1Result).toEqual(expect.objectContaining({ success: true }));

			// Second sync should fail with already-syncing error
			expect(sync2Result).toEqual({
				success: false,
				error: {
					type: 'already-syncing',
					detailMessage: 'Sync already in progress',
				},
			});

			// Verify notice wasn't updated by second sync (it should return immediately)
			expect(mockNotice2._calls).toEqual([]);
		});
	});

	describe('Whole-sync fetch failure', () => {
		it('a whole-sync remote fetch failure leaves localShas/lastFetchedRemoteShas/protectedPathShas untouched', async () => {
			// Reconcile mutates these three stores in-memory before the parallel local/remote
			// fetch runs (fitSync.ts's _doSync). If the fetch then fails, that mutation must
			// roll back like any other failed sync, not just be left alone by a sync that never
			// got far enough to reconcile. See docs/sync-logic.md § Network Interruption case 1.
			const fitSync = createFitSync();
			const textRule = JSON.stringify({ '.obsidian/foo': { format: 'text' } });
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				{ path: '.obsidian/foo', content: FileContent.fromPlainText('{"theme":"dark"}') },
			], []);
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({})); // ineligible: passive observe only
			await syncAndHandleResult(fitSync, createMockNotice());

			const reconcileStateBefore = {
				localShas: { ...fitSync.fit.localShas },
				lastFetchedRemoteShas: { ...fitSync.fit.lastFetchedRemoteShas },
				protectedPathShas: { ...fitSync.fit.protectedPathShas },
			};

			localVault.setFile(FITATTRIBUTES_PATH, textRule); // now eligible - this sync would reconcile
			remoteVault.setFailure(VaultError.network("Couldn't reach GitHub API"));
			const failedResult = await syncAndHandleResult(fitSync, createMockNotice());

			expect(failedResult).toEqual(expect.objectContaining({ success: false }));
			expect(fitSync.fit).toEqual(expect.objectContaining(reconcileStateBefore));

			// Retry succeeds once the network recovers - nothing was left half-applied.
			remoteVault.clearFailure();
			const retryResult = await syncAndHandleResult(fitSync, createMockNotice());
			expect(retryResult).toEqual(expect.objectContaining({ success: true }));
			expect(fitSync.fit.localShas['.obsidian/foo']).toBeDefined();
		});
	});

	describe('Per-File Error Handling', () => {
		describe('a tracked file that cannot be read locally', () => {
			// Whatever the file type, local state is unknown: a remote change clashes (a remote
			// deletion without a _fit/ copy), and otherwise the file is left alone and reported.
			let fitSync: FitSync;
			beforeEach(() => {
				fitSync = createFitSync();
			});

			/** A local file that has already synced, so it has a baseline and a remote copy. */
			async function givenSyncedFile(path: string, content: string) {
				localVault.setFile(path, content);
				await syncWithNotice(fitSync);
			}
			const makeUnreadable = (path: string) => localVault.setUnreadableFiles([path]);
			const makeReadable = () => localVault.setUnreadableFiles([]);

			it('given no remote change, should sync the other files, leave it alone and report it', async () => {
				await givenSyncedFile('good-file.md', 'good content');
				await givenSyncedFile('bad-file.md', 'bad content');
				localVault.setFile('good-file.md', 'good edited');
				makeUnreadable('bad-file.md');

				const { result, notice } = await syncWithNotice(fitSync);

				expectCleanSync(result);
				expect(remoteVault.getAllFilesAsRaw()).toEqual({
					'bad-file.md': 'bad content', // not deleted and not re-uploaded
					'good-file.md': 'good edited', // the other file still synced
				});
				expect(localVault.getAllFilesAsRaw()).toEqual({
					'bad-file.md': 'bad content', // untouched
					'good-file.md': 'good edited',
				});
				expectFinalNotice(notice, /^Sync incomplete[\s\S]*couldn't be read locally[\s\S]*• bad-file\.md/);
			});

			it('given no remote change, should still push a later local deletion once it can be read, since its baseline was kept', async () => {
				await givenSyncedFile('bad-file.md', 'bad content');
				makeUnreadable('bad-file.md');
				await syncWithNotice(fitSync); // left alone
				makeReadable();
				localVault.deleteFile('bad-file.md');

				await syncWithNotice(fitSync);

				expect(remoteVault.getAllFilesAsRaw()).toEqual({
					// 'bad-file.md' absent: without its kept baseline the deletion would not be seen
				});
			});

			it('given an unreadable .fitattributes.json, should not delete the tracked .obsidian/ files it enables from the remote', async () => {
				const rules = '{".obsidian/foo":{"format":"text"}}';
				localVault.setFile(FITATTRIBUTES_PATH, rules);
				localVault.setSyncHiddenFiles(true);
				await remoteVault.applyChanges([{ path: '.obsidian/foo', content: FileContent.fromPlainText('{"theme":"dark"}') }], []);
				await syncWithNotice(fitSync); // 1st: observes remote content, caches SHA only
				await syncWithNotice(fitSync); // 2nd: reconciles, establishes tracked baseline for .obsidian/foo
				makeUnreadable(FITATTRIBUTES_PATH);

				const { result } = await syncWithNotice(fitSync);

				expectCleanSync(result);
				expect(remoteVault.getAllFilesAsRaw()).toEqual({
					[FITATTRIBUTES_PATH]: rules, // the rules file itself, not re-uploaded
					'.obsidian/foo': '{"theme":"dark"}', // not deleted, though no rules apply this sync
				});
				expect(localVault.getAllFilesAsRaw()).toEqual({
					[FITATTRIBUTES_PATH]: rules, // untouched
					'.obsidian/foo': '{"theme":"dark"}', // untouched
				});
			});

			it('given a local edit that becomes unreadable after the scan, should not push it and retry next sync', async () => {
				await givenSyncedFile('bad-file.md', 'bad content');
				localVault.setFile('bad-file.md', 'bad edited');
				localVault.setUnreadableFiles(['bad-file.md'], { inScan: false });

				const { result } = await syncWithNotice(fitSync);

				expectCleanSync(result);
				expect(remoteVault.getAllFilesAsRaw()).toEqual({
					'bad-file.md': 'bad content', // the edit was not pushed
				});

				makeReadable();
				await syncWithNotice(fitSync);
				expect(remoteVault.getAllFilesAsRaw()).toEqual({
					'bad-file.md': 'bad edited', // the edit was not lost: retried once readable
				});
			});

			it('given a remote edit, should clash: keep the local file and save the remote copy to _fit/', async () => {
				await givenSyncedFile('bad-file.md', 'bad content');
				await remoteVault.setFile('bad-file.md', 'remote edit');
				makeUnreadable('bad-file.md');

				const { result } = await syncWithNotice(fitSync);

				expect(result).toEqual(expect.objectContaining({
					success: true,
					clash: [{ path: 'bad-file.md', localState: 'MODIFIED', remoteOp: 'MODIFIED' }],
				}));
				expect(remoteVault.getAllFilesAsRaw()).toEqual({
					'bad-file.md': 'remote edit', // not overwritten by the unreadable local file
				});
				expect(localVault.getAllFilesAsRaw()).toEqual({
					'_fit/bad-file.md': 'remote edit', // remote's copy, for the user to merge
					'bad-file.md': 'bad content', // local kept
				});

				// Once it reads again the clash is still pending, so local does not silently overwrite remote's edit.
				makeReadable();
				await syncWithNotice(fitSync);
				expect(remoteVault.getAllFilesAsRaw()).toEqual({
					'bad-file.md': 'remote edit', // still not overwritten
				});
				expect(localVault.getAllFilesAsRaw()).toEqual({
					'_fit/bad-file.md': 'remote edit', // still waiting for the user
					'bad-file.md': 'bad content',
				});
			});

			it('given a remote deletion, should clash without deleting the local file or writing a _fit/ copy', async () => {
				await givenSyncedFile('bad-file.md', 'bad content');
				await remoteVault.applyChanges([], ['bad-file.md']);
				makeUnreadable('bad-file.md');

				const { result } = await syncWithNotice(fitSync);

				expect(result).toEqual(expect.objectContaining({
					success: true,
					clash: [{ path: 'bad-file.md', localState: 'MODIFIED', remoteOp: 'REMOVED' }],
				}));
				expect(remoteVault.getAllFilesAsRaw()).toEqual({
					// 'bad-file.md' absent: remote deleted it
				});
				expect(localVault.getAllFilesAsRaw()).toEqual({
					'bad-file.md': 'bad content', // kept: not deleted, and no _fit/ copy since remote has none
				});
			});
		});

		it('should write successful files despite other per-file local write failures, and retry the failed ones next sync', async () => {
			const fitSync = createFitSync();

			// Set up remote files that will need to be written locally
			remoteVault.setFile('good-file.md', 'content 1');
			remoteVault.setFile('readonly-file.md', 'content 2');
			remoteVault.setFile('another-readonly.md', 'content 3');

			// Mock writeFile to throw errors for specific files
			localVault.setMockWriteFile(async (path) => {
				if (path === 'readonly-file.md') {
					throw new Error('EACCES: permission denied');
				}
				if (path === 'another-readonly.md') {
					throw new Error('EROFS: read-only file system');
				}
			});

			const mockNotice = createMockNotice();

			const result = await fitSync.sync(mockNotice as any);

			expect(result.success).toBe(true);
			expect(localVault.getAllFilesAsRaw()).toHaveProperty('good-file.md');
			expect(localStoreState.localShas).toEqual({ 'good-file.md': expect.any(String) });
			expect(localStoreState.lastFetchedRemoteShas).toEqual({ 'good-file.md': expect.any(String) });

			expect(mockNotice._calls).toEqual([
				{ method: 'setMessage', args: ['Checking for changes...'] },
				{ method: 'setMessage', args: ['Uploading local changes'] },
				{ method: 'setMessage', args: ['Writing remote changes to local'] },
				{
					method: 'setMessage', args: [
						expect.stringMatching(/Sync incomplete[\s\S]*(readonly-file\.md[\s\S]*another-readonly\.md|another-readonly\.md[\s\S]*readonly-file\.md)/)
					]
				}
			]);

			localVault.setMockWriteFile(null);
			const mockNotice2 = createMockNotice();
			const result2 = await fitSync.sync(mockNotice2 as any);
			expect(result2.success).toBe(true);
			expect(localVault.getAllFilesAsRaw()).toEqual(expect.objectContaining({
				'readonly-file.md': expect.anything(),
				'another-readonly.md': expect.anything(),
			}));
		});

		it('should retry a failed local delete next sync instead of losing track of the file', async () => {
			const fitSync = createFitSync();

			remoteVault.setFile('doomed.md', 'content');
			await syncAndHandleResult(fitSync, createMockNotice());

			await remoteVault.applyChanges([], ['doomed.md']);
			localVault.setMockDeleteFile(async (path) => {
				if (path === 'doomed.md') {
					throw new Error('EBUSY: resource busy');
				}
			});

			const result = await fitSync.sync(createMockNotice() as any);

			expect(result.success).toBe(true);
			expect(localVault.getAllFilesAsRaw()).toHaveProperty('doomed.md');
			expect(localStoreState.localShas).toEqual({ 'doomed.md': expect.any(String) });
			expect(localStoreState.lastFetchedRemoteShas).toEqual({ 'doomed.md': expect.any(String) });

			localVault.setMockDeleteFile(null);
			const result2 = await fitSync.sync(createMockNotice() as any);

			expect(result2.success).toBe(true);
			expect(localVault.getAllFilesAsRaw()).not.toHaveProperty('doomed.md');
			expect(localStoreState.localShas).toEqual({});
			expect(localStoreState.lastFetchedRemoteShas).toEqual({});
		});

		it('should handle remote write failures with file path in error message', async () => {
			// Arrange
			const fitSync = createFitSync();

			// Set up local files that will need to be pushed to remote
			localVault.setFile('file-to-push.md', 'local content');

			// Mock remote vault to fail on write
			remoteVault.setFailure(new Error('Failed to process file-to-push.md: API rate limit exceeded'));

			const mockNotice = createMockNotice();

			// Act
			await syncAndHandleResult(fitSync, mockNotice);

			// Assert - Verify error message includes the file path context
			// Note: Remote write fails fast before "Uploading local changes" message
			expect(mockNotice._calls).toEqual([
				{ method: 'setMessage', args: ['Checking for changes...'] },
				{
					method: 'setMessage', args: [
						expect.stringMatching(/Sync failed:.*file-to-push\.md/),
						true]
				}
			]);
		});

		it('should show per-file errors with individual error messages in "Failed files:" section', async () => {
			// This test verifies that per-file errors are properly displayed with
			// both the file path and the specific error message for each file.

			// Arrange
			const fitSync = createFitSync();
			localVault.setFile('problematic-file.md', 'local content');

			// Simulate RemoteGitHubVault error pattern: VaultError with errors array
			const fileError = new Error('API error: rate limit exceeded');
			const vaultError = VaultError.network(
				'Failed to process 1 file(s) for remote upload',
				{
					errors: [{ path: 'problematic-file.md', error: fileError }],
					failedPaths: ['problematic-file.md']
				}
			);
			remoteVault.setFailure(vaultError);

			const mockNotice = createMockNotice();

			// Act
			await syncAndHandleResult(fitSync, mockNotice);

			// Assert - Verify the error message has the structured "Failed files:" section
			const errorCall = mockNotice._calls.find(
				(call: any) => call.method === 'setMessage' && call.args[1] === true
			);
			expect(errorCall).toBeDefined();
			const errorMessage = errorCall!.args[0];

			// Should have "Failed files:" section with bullet point and error message
			expect(errorMessage).toMatch(/Failed files:\s+•\s+problematic-file\.md:\s+API error: rate limit exceeded/);
		});
	});

	describe('Remote file added by another device between fetch and push', () => {
		it('pulls a file another device added mid-sync on the retry', async () => {
			const fitSync = createFitSync();
			await localVault.setFile('a.md', 'a');
			await remoteVault.setFile('a.md', 'a');
			await syncAndHandleResult(fitSync, createMockNotice());

			// Local edit forces a push. Right as the push starts, another device pushes Now.md,
			// after this sync already fetched the remote tree.
			await localVault.setFile('a.md', 'a edited');
			remoteVault.onceBeforeApplyChanges = () => remoteVault.pushFromOtherDevice('Now.md', 'from other device');
			const first = await fitSync.sync(createMockNotice() as any);
			expect(first).toEqual({ success: false, error: expect.objectContaining({ type: 'remote_changed' }) });

			await syncAndHandleResult(fitSync, createMockNotice());

			expect(localVault.getAllFilesAsRaw()).toEqual({
				'Now.md': 'from other device', // Pulled by the retry
				'a.md': 'a edited',            // This device's edit
			});
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				'Now.md': 'from other device', // The other device's push, kept
				'a.md': 'a edited',            // Pushed by the retry
			});
		});
	});

	describe('Another device pushes the same file mid-sync (#453)', () => {
		it('does not overwrite the other device\'s edit; the retry merges both', async () => {
			const fitSync = createFitSync();
			await localVault.setFile('b.md', 'base');
			await remoteVault.setFile('b.md', 'base');
			await syncAndHandleResult(fitSync, createMockNotice());

			// This device edits b.md; right as it pushes, another device pushes its own b.md edit.
			await localVault.setFile('b.md', 'base\nmine');
			remoteVault.onceBeforeApplyChanges = () => remoteVault.pushFromOtherDevice('b.md', 'theirs\nbase');
			const first = await fitSync.sync(createMockNotice() as any);

			expect(first).toEqual({
				success: false,
				error: expect.objectContaining({ type: 'remote_changed' }),
			});
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				'b.md': 'theirs\nbase', // The other device's push, not overwritten
			});
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'b.md': 'base\nmine', // This device's edit, still unpushed
			});

			// The retry sees both edits: they touch different lines, so they merge locally,
			// and the sync after that pushes the merge. Neither edit is lost.
			const second = await fitSync.sync(createMockNotice() as any);
			expect(second).toEqual(expect.objectContaining({ success: true, pendingPush: ['b.md'] }));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'b.md': 'theirs\nbase\nmine', // Merged: their first line plus my last line
			});
			await syncAndHandleResult(fitSync, createMockNotice());
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				'b.md': 'theirs\nbase\nmine', // The merge reached the remote
			});
		});
	});

	describe('Only Commit SHA Changed', () => {
		it('should update commit SHA when remote commit changes but no tracked files changed', async () => {
			// Arrange - Set up initial synced state
			const fitSync = createFitSync();
			localVault.setFile('tracked.md', 'content');
			remoteVault.setFile('tracked.md', 'content');

			// Initial sync to establish baseline
			const mockNotice1 = createMockNotice();
			await syncAndHandleResult(fitSync, mockNotice1);
			const initialCommitSha = localStoreState.lastFetchedCommitSha;

			// Act - Simulate external tool pushing commit that doesn't affect our tracked files
			// This simulates a `.gitignore` change or other file we don't track
			// We need to bypass FakeRemoteVault's normal file APIs and directly manipulate the commit SHA
			// to simulate a commit that affects only files we filter out

			// Hack: Directly set a new commit SHA on the fake vault without changing tracked files
			const newCommitSha = ('commit-' + Date.now()) as CommitSha;
			(remoteVault as any).commitSha = newCommitSha;

			// Second sync - should detect commit SHA change even though no file changes
			const mockNotice2 = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice2);

			// Assert
			expect(result).toEqual(expect.objectContaining({success: true}));
			expect(mockNotice2._calls).toEqual([
				{method: 'setMessage', args: ['Checking for changes...']},
				{method: 'setMessage', args: ['Uploading local changes']},
				{method: 'setMessage', args: ['Writing remote changes to local']},
				{method: 'setMessage', args: ['Sync successful']}
			]);

			// Verify commit SHA was updated (this is the key behavior being tested)
			expect(localStoreState.lastFetchedCommitSha).toBe(newCommitSha);
			expect(localStoreState.lastFetchedCommitSha).not.toBe(initialCommitSha);

			// Verify no file operations (truly empty - no changes to tracked files)
			expect(result).toMatchObject({
				changeGroups: [
					{heading: 'Local file updates:', changes: []},
					{heading: 'Remote file updates:', changes: []}
				],
				clash: []
			});
		});
	});

	describe('Concurrent sync coordination (main.ts UI state management)', () => {
		/**
		 * These tests simulate the counter-based coordination logic from main.ts
		 * (onSyncStart/onSyncEnd) to verify correct UI state management under
		 * concurrent sync attempts. This tests the race condition fixes.
		 */

		it('should keep animation active until all manual syncs complete', () => {
			// Simulate the counter-based coordination from main.ts
			const state = {
				activeSyncRequests: 0,
				activeManualSyncRequests: 0,
				animationActive: false,
				noticeCreated: false
			};

			// Helper that mimics onSyncStart/onSyncEnd behavior with manual completion
			const simulateSync = (triggerType: 'manual' | 'auto') => {
				// onSyncStart behavior
				state.activeSyncRequests++;
				if (triggerType === 'manual') {
					state.activeManualSyncRequests++;
					if (state.activeManualSyncRequests === 1) {
						state.animationActive = true;
					}
				}
				if (state.activeSyncRequests === 1) {
					state.noticeCreated = true;
				}

				// Return a function to complete this sync (simulates onSyncEnd)
				return () => {
					state.activeSyncRequests--;
					if (triggerType === 'manual') {
						state.activeManualSyncRequests--;
						if (state.activeManualSyncRequests === 0) {
							state.animationActive = false;
						}
					}
					if (state.activeSyncRequests === 0) {
						state.noticeCreated = false;
					}
				};
			};

			// Race condition scenario from user's bug report:
			// - Sync 1 starts (manual, long-running)
			// - Sync 2 attempted (manual, gets already-syncing)
			// - Sync 3 attempted (manual, gets already-syncing)
			// - Animation should persist until Sync 1 finishes
			const completeSync1 = simulateSync('manual');
			const completeSync2 = simulateSync('manual');
			const completeSync3 = simulateSync('manual');

			// After starting all syncs, verify state
			expect(state).toEqual({
				activeSyncRequests: 3,
				activeManualSyncRequests: 3,
				animationActive: true,
				noticeCreated: true,
			});

			// Complete quick syncs (would have gotten already-syncing in real scenario)
			completeSync2();
			completeSync3();

			// After quick syncs finish, animation should STILL be active
			expect(state).toMatchObject({
				activeManualSyncRequests: 1, // Still one active
				animationActive: true, // ✅ Bug would have cleared this early
				noticeCreated: true, // Notice still active
			});

			// After long sync finishes, animation should clear
			completeSync1();
			expect(state).toMatchObject({
				activeManualSyncRequests: 0,
				animationActive: false,
				noticeCreated: false,
			});
		});

		it('should keep manual animation active during auto-sync', () => {
			// Verify separate counters for manual vs auto
			const state = {
				activeSyncRequests: 0,
				activeManualSyncRequests: 0,
				animationActive: false,
			};

			const simulateSync = (triggerType: 'manual' | 'auto') => {
				// onSyncStart
				state.activeSyncRequests++;
				if (triggerType === 'manual') {
					state.activeManualSyncRequests++;
					if (state.activeManualSyncRequests === 1) {
						state.animationActive = true;
					}
				}

				// Return completion function
				return () => {
					state.activeSyncRequests--;
					if (triggerType === 'manual') {
						state.activeManualSyncRequests--;
						if (state.activeManualSyncRequests === 0) {
							state.animationActive = false;
						}
					}
				};
			};

			// Scenario: Auto-sync starts, then manual sync during it
			const completeAutoSync = simulateSync('auto');
			const completeManualSync = simulateSync('manual');

			// Manual sync should show animation
			expect(state).toMatchObject({
				animationActive: true,
				activeSyncRequests: 2,
			});

			// After manual completes, animation should clear even though auto still running
			completeManualSync();
			expect(state).toMatchObject({
				animationActive: false,
				activeSyncRequests: 1, // Auto still running
			});

			completeAutoSync();
			expect(state.activeSyncRequests).toBe(0);
		});

		it('should create only one notice for concurrent requests', () => {
			// Verify single shared notice for all concurrent syncs
			const state = {
				activeSyncRequests: 0,
				noticeCount: 0,
			};

			const simulateSync = () => {
				// onSyncStart
				state.activeSyncRequests++;
				if (state.activeSyncRequests === 1) {
					state.noticeCount++; // Only first request creates notice
				}

				// Return completion function
				return () => {
					state.activeSyncRequests--;
					if (state.activeSyncRequests === 0) {
						state.noticeCount--; // Last request cleans up notice
					}
				};
			};

			// Start multiple concurrent syncs
			const completeSync1 = simulateSync();
			const completeSync2 = simulateSync();
			const completeSync3 = simulateSync();

			// During concurrent execution, should only have one notice
			expect(state).toMatchObject({
				noticeCount: 1,
				activeSyncRequests: 3,
			});

			// Complete some syncs
			completeSync2();
			completeSync3();
			expect(state).toMatchObject({
				noticeCount: 1, // Still just one notice
				activeSyncRequests: 1,
			});

			// Complete last sync
			completeSync1();
			expect(state).toMatchObject({
				noticeCount: 0, // Cleaned up after last completes
				activeSyncRequests: 0,
			});
		});
	});

	describe('🔤 Encoding corruption detection (Issue #51)', () => {
		it('should create FitNotice when localVault.applyChanges returns userWarning', async () => {
			// Test that FitSync properly handles userWarning from vault operations
			// Actual detection logic is tested in localVault.test.ts

			// Mock FitNotice to avoid DOM dependencies
			const fitNoticeSpy = vi.spyOn(FitNotice.prototype, 'show').mockImplementation(() => {});

			// Mock localVault.applyChanges to return a userWarning
			const mockApplyChanges = vi.spyOn(localVault, 'applyChanges').mockResolvedValue({
				changes: [{ path: 'test.md', type: 'ADDED' }],
				newBaselineStates: Promise.resolve({ 'test.md': 'mock-sha' as BlobSha }),
				userWarning: '⚠️ Encoding Issue Detected\nSuspicious filename patterns found during sync.'
			});

			// Setup a simple sync scenario
			remoteVault.setFile('test.md', 'content');
			localStoreState = makeLocalStore({
				localShas: {},
				lastFetchedRemoteShas: {},
				lastFetchedCommitSha: remoteVault.getCommitSha()
			});

			const fitSync = createFitSync();
			const mockNotice = createMockNotice();
			const result = await syncAndHandleResult(fitSync, mockNotice);

			// Sync should succeed (warnings are informational, not errors)
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// Verify FitNotice.show() was called (warning notice was created and shown)
			expect(fitNoticeSpy).toHaveBeenCalled();

			mockApplyChanges.mockRestore();
			fitNoticeSpy.mockRestore();
		});
	});

	describe('Fit settings - GitHub config', () => {
		const githubVault = (fit: Fit): RemoteGitHubVault => {
			expect(fit.remoteVault).toBeInstanceOf(RemoteGitHubVault);
			return fit.remoteVault as RemoteGitHubVault;
		};

		it('should have an unconfigured remoteVault when there is no PAT', () => {
			const fit = new Fit(
				{ ...testSettings, pat: '' } as FitSettings,
				localStoreState,
				{} as unknown as Vault
			);

			expect(fit.remoteVault.isConfigured).toBe(false);
		});

		it('should fail clearly, not with a TypeError, when an unconfigured remoteVault is used', async () => {
			const fit = new Fit(
				{ ...testSettings, pat: '' } as FitSettings,
				localStoreState,
				{} as unknown as Vault
			);

			await expect(fit.remoteVault.readFromSource()).rejects.toThrow('Remote vault is not configured');
		});

		it('should have an unconfigured remoteVault after clearRemoteVault', () => {
			const fit = new Fit(
				{ ...testSettings, pat: 'token', owner: 'valid-owner' } as FitSettings,
				localStoreState,
				{} as unknown as Vault
			);
			expect(fit.remoteVault.isConfigured).toBe(true);

			fit.clearRemoteVault();

			expect(fit.remoteVault.isConfigured).toBe(false);
		});

		it('should update remoteVault when loadSettings is called with new owner', () => {
			const initialSettings = {
				...testSettings,
				owner: 'initial-owner'
			} as FitSettings;

			const fit = new Fit(
				initialSettings,
				localStoreState,
				{} as unknown as Vault
			);

			expect(githubVault(fit).getOwner()).toBe('initial-owner');

			// Update settings with new owner
			fit.loadSettings({
				...initialSettings,
				owner: 'new-owner'
			});

			expect(githubVault(fit).getOwner()).toBe('new-owner');
		});

		it('should recreate remoteVault after clearRemoteVault is called (re-authentication scenario)', () => {
			// Scenario: User auth fails, clearRemoteVault is called, then user enters new PAT
			const initialSettings = {
				...testSettings,
				pat: 'old-token',
				owner: 'valid-owner',
			} as FitSettings;

			const fit = new Fit(
				initialSettings,
				localStoreState,
				{} as unknown as Vault
			);

			expect(githubVault(fit).getOwner()).toBe('valid-owner');

			// Simulate auth failure - clearRemoteVault is called
			fit.clearRemoteVault();

			// Now loadSettings with empty owner should create new remoteVault
			fit.loadSettings({
				...initialSettings,
				pat: 'new-token',
				owner: ''
			});

			// New vault should have empty owner (will be set after getUser() succeeds)
			expect(githubVault(fit).getOwner()).toBe('');
		});

		it('should not recreate remoteVault when PAT is empty', () => {
			const initialSettings = {
				...testSettings,
				pat: 'valid-token',
				owner: 'valid-owner',
			} as FitSettings;

			const fit = new Fit(
				initialSettings,
				localStoreState,
				{} as unknown as Vault
			);

			const originalVault = fit.remoteVault;

			// Clear PAT - should preserve existing remoteVault
			fit.loadSettings({
				...initialSettings,
				pat: '',
				owner: 'valid-owner',
			});

			// remoteVault should be the same instance (not recreated)
			expect(fit.remoteVault).toBe(originalVault);
		});

		it('should read v1.3 settings correctly', () => {
			// CAUTION: don't change these expected settings unless you know what
			// you're doing or you'll break existing users' saved settings.
			const v13settings = {
				pat: 'fake-test-token',
				owner: 'test-owner',
				repo: 'test-repo',
				branch: 'test-branch',
				deviceName: 'test-device'
			};

			// Given: Stored settings as of v1.3
			const fit = new Fit(
				{ ...DEFAULT_SETTINGS, ...v13settings },
				localStoreState,
				{} as unknown as Vault
			);

			// Then: The remoteVault should be created with the correct owner etc.
			expect(githubVault(fit).getOwner()).toBe(v13settings.owner);
			expect(githubVault(fit).getRepo()).toBe(v13settings.repo);
			expect(githubVault(fit).getBranch()).toBe(v13settings.branch);
		});
	});

	describe('unpushedFiles — partial sync tracking for 422 size-limit skips', () => {
		it('first sync with skipped file: populates unpushedFiles, syncs other files, returns success', async () => {
			// Arrange: one normal file + one that will be skipped
			const fitSync = createFitSync();
			localVault.setFile('normal.md', 'normal content');
			localVault.setFile('huge.mp4', 'big file content');
			remoteVault.setSkippedPaths(['huge.mp4']);
			const fitNoticeSpy = vi.spyOn(FitNotice.prototype, 'show').mockImplementation(() => {});

			// Act
			const mockNotice = createMockNotice();
			const result = await fitSync.sync(mockNotice as any);

			// Assert: sync succeeded
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// Assert: first-encounter sticky notice was shown
			expect(fitNoticeSpy).toHaveBeenCalled();

			// Assert: normal file was pushed, huge.mp4 was not
			expect(remoteVault.getAllFilesAsRaw()).toEqual({ 'normal.md': 'normal content' });

			// Assert: unpushedFiles tracks the skipped path
			expect(localStoreState.unpushedFiles).toEqual({
				'huge.mp4': expect.any(String)
			});

			// Assert: localShas cache includes both files (huge.mp4 treated as "synced" by cache
			// so sync engine won't retry it — unpushedFiles is the tracking mechanism)
			expect(localStoreState.localShas).toMatchObject({
				'huge.mp4': expect.any(String),
				'normal.md': expect.any(String),
			});
		});

		it('first sync with only the skipped file (no other local changes): still succeeds and tracks it', async () => {
			// Arrange: only the large file — no other local changes
			const fitSync = createFitSync();
			localVault.setFile('huge.mp4', 'big file content');
			remoteVault.setSkippedPaths(['huge.mp4']);
			const fitNoticeSpy = vi.spyOn(FitNotice.prototype, 'show').mockImplementation(() => {});

			// Act
			const mockNotice = createMockNotice();
			const result = await fitSync.sync(mockNotice as any);

			// Assert: sync succeeds (not a failure)
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// Assert: sticky notice shown for first encounter
			expect(fitNoticeSpy).toHaveBeenCalled();

			// Assert: nothing pushed to remote
			expect(remoteVault.getAllFilesAsRaw()).toEqual({});

			// Assert: file is tracked as unpushed
			expect(localStoreState.unpushedFiles).toEqual({ 'huge.mp4': expect.any(String) });
		});

		it('subsequent manual sync with unchanged skipped file: brief reminder in notice, no upload attempted', async () => {
			// Arrange: pre-populate unpushedFiles as if previous sync had already skipped the file
			localVault.setFile('huge.mp4', 'big file content');
			const hugeFileContent = FileContent.fromPlainText('big file content');
			const hugeFileSha = await LocalVault.fileSha1('huge.mp4', hugeFileContent);
			localStoreState = makeLocalStore({
				...localStoreState,
				localShas: { 'huge.mp4': hugeFileSha as BlobSha },
				lastFetchedRemoteShas: {},
				unpushedFiles: { 'huge.mp4': hugeFileSha as BlobSha }
			});
			const fitSync = createFitSync();
			// Do NOT set skippedPaths — no upload attempt should happen
			const remoteApplySpy = vi.spyOn(remoteVault, 'applyChanges');

			// Act
			const mockNotice = createMockNotice();
			const result = await fitSync.sync(mockNotice as any);

			// Assert: sync succeeded
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// Assert: no upload was attempted (huge.mp4 has no local change vs cache)
			expect(remoteApplySpy).not.toHaveBeenCalled();

			// Assert: unpushedFiles still tracks the file
			expect(localStoreState.unpushedFiles).toHaveProperty('huge.mp4');

			// Assert: brief reminder in success message (not a separate popup)
			expect(mockNotice.setMessage).toHaveBeenCalledWith(
				expect.stringContaining('still need manual sync')
			);
		});

		it('file modified locally after skip: removed from unpushedFiles on next sync', async () => {
			// Arrange: file was previously skipped with old SHA
			localVault.setFile('huge.mp4', 'modified content'); // Different content = new SHA
			const oldSha = 'old-sha-from-before-modification' as BlobSha;
			localStoreState = makeLocalStore({
				...localStoreState,
				localShas: { 'huge.mp4': oldSha }, // Out of date — will cause localChanges detection
				lastFetchedRemoteShas: {},
				unpushedFiles: { 'huge.mp4': oldSha }
			});
			const fitSync = createFitSync();
			// Don't skip this time — let the file attempt to push (simulates user modified file)
			// The new content will be written normally

			// Act
			const mockNotice = createMockNotice();
			const result = await fitSync.sync(mockNotice as any);

			// Assert: sync succeeded and file was pushed, no longer stuck
			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(remoteVault.getAllFilesAsRaw()).toMatchObject({ 'huge.mp4': expect.any(String) });
			expect(localStoreState.unpushedFiles).not.toHaveProperty('huge.mp4');
		});

		it('remote change for skipped file: removed from unpushedFiles (user pushed via git)', async () => {
			// Arrange: file was previously skipped; now it appears as a remote change
			// (simulates user running `git push` outside Obsidian to upload the same content)
			const content = 'manually pushed content';
			await remoteVault.setFile('huge.mp4', content);
			localVault.setFile('huge.mp4', content);
			// Use real canonical SHA — parity optimization will detect match and skip download
			const hugeFileSha = await LocalVault.fileSha1('huge.mp4', FileContent.fromPlainText(content));
			localStoreState = makeLocalStore({
				...localStoreState,
				localShas: { 'huge.mp4': hugeFileSha },
				lastFetchedRemoteShas: {}, // Remote SHA unknown → will be detected as remote add
				unpushedFiles: { 'huge.mp4': hugeFileSha }
			});
			const fitSync = createFitSync();

			// Act
			const mockNotice = createMockNotice();
			const result = await fitSync.sync(mockNotice as any);

			// Assert: sync succeeded and unpushedFiles entry cleared
			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(localStoreState.unpushedFiles).not.toHaveProperty('huge.mp4');
		});
	});

	describe('rateLimitedPaths — transient upload failure retry', () => {
		it('rate-limited file: localShas cleared so it is re-detected on next sync', async () => {
			const fitSync = createFitSync();
			localVault.setFile('normal.md', 'normal content');
			localVault.setFile('blocked.md', 'blocked content');
			remoteVault.setRateLimitedPaths(['blocked.md']);

			const result = await fitSync.sync(createMockNotice() as any);

			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(remoteVault.getAllFilesAsRaw()).toEqual({ 'normal.md': 'normal content' });
			// Exact localShas shape: normal.md present, blocked.md absent (re-detected next sync)
			expect(localStoreState.localShas).toEqual({ 'normal.md': expect.any(String) });
			expect(localStoreState.unpushedFiles).toEqual({});
		});

		it.each([
			{ desc: 'manual sync', isAutoSync: false },
			{ desc: 'auto sync', isAutoSync: true },
		])('shows "Sync incomplete" notice ($desc)', async ({ isAutoSync }) => {
			const fitSync = createFitSync();
			localVault.setFile('blocked.md', 'content');
			remoteVault.setRateLimitedPaths(['blocked.md']);

			const mockNotice = createMockNotice();
			await fitSync.sync(mockNotice as any, { isAutoSync });

			const finalMessage = mockNotice.setMessage.mock.calls.at(-1)?.[0] as string;
			expect(finalMessage).toContain('Sync incomplete');
			expect(finalMessage).toContain('blocked.md');
		});

		it('next sync retries rate-limited file after localShas cleared', async () => {
			const fitSync = createFitSync();
			localVault.setFile('blocked.md', 'content');
			remoteVault.setRateLimitedPaths(['blocked.md']);
			await fitSync.sync(createMockNotice() as any);

			const result = await fitSync.sync(createMockNotice() as any);

			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(remoteVault.getAllFilesAsRaw()).toEqual({ 'blocked.md': 'content' });
			expect(localStoreState.localShas).toEqual({ 'blocked.md': expect.any(String) });
		});

		it('rate-limited modified file: deleting locally before retry removes it from remote', async () => {
			// Sync 1: push blocked.md to remote, establishing a baseline SHA
			const fitSync = createFitSync();
			localVault.setFile('blocked.md', 'original content');
			await fitSync.sync(createMockNotice() as any);
			expect(remoteVault.getAllFilesAsRaw()).toEqual({ 'blocked.md': 'original content' });

			// Sync 2: user modifies the file, but upload is rate-limited
			localVault.setFile('blocked.md', 'modified content');
			remoteVault.setRateLimitedPaths(['blocked.md']);
			await fitSync.sync(createMockNotice() as any);
			// baseline SHA preserved (not deleted) so the file remains tracked
			expect(localStoreState.localShas).toEqual({ 'blocked.md': expect.any(String) });

			// User deletes the file locally before the next sync
			localVault.deleteFile('blocked.md');

			// Sync 3: deletion should be detected (baseline present) and removed from remote
			const result = await fitSync.sync(createMockNotice() as any);

			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(remoteVault.getAllFilesAsRaw()).toEqual({});
		});
	});

	describe('SHA migration (localSha → localShas)', () => {
		describe('loadLocalStore field mapping', () => {
			it('localShas only (clean v2) — no migration, localSha empty', () => {
				const canonicalShas = { 'note.md': 'canonical-sha' as BlobSha };
				const fit = createFit(makeLocalStore({
					localShas: canonicalShas,
				}));

				expect(fit.localShas).toEqual(canonicalShas);
				expect(fit.localSha).toEqual({});
			});

			it('localSha only (legacy data) — localShas empty, localSha populated', () => {
				const legacyShas = { 'note.md': 'legacy-sha' as BlobSha };
				const fit = createFit(makeLocalStore({
					localShas: {},
					localSha: legacyShas,
				}));

				expect(fit.localShas).toEqual({});
				expect(fit.localSha).toEqual(legacyShas);
			});

			it('both present (downgrade scenario) — both populated', () => {
				const canonicalShas = { 'file1.md': 'canonical-sha' as BlobSha };
				const legacyShas = { 'file2.md': 'legacy-sha' as BlobSha };
				const fit = createFit(makeLocalStore({
					localShas: canonicalShas,
					localSha: legacyShas,
				}));

				expect(fit.localShas).toEqual(canonicalShas);
				expect(fit.localSha).toEqual(legacyShas);
			});
		});

		describe('getLocalChanges: per-file migration', () => {
			it('unchanged file with legacy SHA — promoted silently, not in changes', async () => {
				const content = FileContent.fromPlainText('hello world');
				localVault.setFile('note.md', content);
				const legacySha = await LocalVault.fileLegacySha1('note.md', content);

				const fit = createFit(makeLocalStore({
					localShas: {},
					localSha: { 'note.md': legacySha },
					lastFetchedRemoteShas: {},
					lastFetchedCommitSha: null,
				}));

				const { changes } = await fit.getLocalChanges();

				expect(changes).toEqual([]);
				expect(fit.localShas['note.md']).toBeTruthy(); // canonical SHA adopted
				expect(fit.localSha).toEqual({});              // entry fully promoted
			});

			it('changed file with legacy SHA — detected as ADDED, entry cleared', async () => {
				// Legacy SHA was stored for 'old content'; file now has 'new content'
				localVault.setFile('note.md', FileContent.fromPlainText('new content'));
				const legacyShaForOldContent = await LocalVault.fileLegacySha1(
					'note.md', FileContent.fromPlainText('old content')
				);

				const fit = createFit(makeLocalStore({
					localShas: {},
					localSha: { 'note.md': legacyShaForOldContent },
					lastFetchedRemoteShas: {},
					lastFetchedCommitSha: null,
				}));

				const { changes } = await fit.getLocalChanges();

				expect(changes).toContainEqual(expect.objectContaining({ path: 'note.md', type: 'ADDED' }));
				expect(fit.localSha).toEqual({});                 // entry cleared even on mismatch
				expect(fit.localShas['note.md']).toBeUndefined(); // no canonical baseline set
			});

			it('downgrade scenario (both fields) — re-promoted on match', async () => {
				// Both present: old code re-wrote localSha during downgrade
				const content = FileContent.fromPlainText('stable content');
				localVault.setFile('stable.md', content);
				const legacySha = await LocalVault.fileLegacySha1('stable.md', content);
				const oldCanonicalSha = 'old-canonical' as BlobSha;

				const fit = createFit(makeLocalStore({
					localShas: { 'stable.md': oldCanonicalSha },
					localSha: { 'stable.md': legacySha },
					lastFetchedRemoteShas: {},
					lastFetchedCommitSha: null,
				}));

				const { changes } = await fit.getLocalChanges();

				// File content matches legacy SHA → promoted, no change reported
				expect(changes).toEqual([]);
				expect(fit.localSha).toEqual({});              // legacy entry cleared
				expect(fit.localShas['stable.md']).toBeTruthy(); // canonical baseline updated
			});

			it('last legacy entry promoted — localSha becomes empty', async () => {
				const content = FileContent.fromPlainText('only file');
				localVault.setFile('only.md', content);
				const legacySha = await LocalVault.fileLegacySha1('only.md', content);

				const fit = createFit(makeLocalStore({
					localShas: {},
					localSha: { 'only.md': legacySha },
					lastFetchedRemoteShas: {},
					lastFetchedCommitSha: null,
				}));

				await expect(fit.getLocalChanges()).resolves.not.toThrow();
				expect(fit.localSha).toEqual({});
			});

			it('orphaned legacy entry for deleted file — cleaned up', async () => {
				// File exists in localSha but not on disk → should be cleaned up
				const fit = createFit(makeLocalStore({
					localShas: {},
					localSha: { 'deleted.md': 'some-legacy-sha' as BlobSha },
					lastFetchedRemoteShas: {},
					lastFetchedCommitSha: null,
				}));

				// No files on disk
				const { changes } = await fit.getLocalChanges();

				// Orphaned entry cleaned up, no spurious changes
				expect(fit.localSha).toEqual({});
				expect(changes).toEqual([]);
			});
		});

		describe('re-upload safety', () => {
			// After migration, a file whose legacy SHA mismatched appears as ADDED and gets re-uploaded.
			// Re-uploading content that already matches remote is safe (GitHub deduplicates blobs).
			it('file matching remote content re-uploaded without error', async () => {
				const content = 'synced content';
				localVault.setFile('note.md', content);
				await remoteVault.setFile('note.md', content);

				// lastFetchedRemoteShas still accurate from last v2 sync
				const remoteState = await remoteVault.readFromSource();
				const remoteFileSha = remoteState.state['note.md'];

				localStoreState = makeLocalStore({
					localShas: {},  // no baseline — file will appear as ADDED
					lastFetchedRemoteShas: { 'note.md': remoteFileSha },
					lastFetchedCommitSha: remoteState.commitSha,
				});
				const fitSync = createFitSync();

				const result = await fitSync.sync(createMockNotice() as any);

				// Re-upload of already-remote content succeeds — GitHub accepts duplicate blobs
				expect(result).toEqual(expect.objectContaining({ success: true }));
				expect(remoteVault.getAllFilesAsRaw()).toMatchObject({ 'note.md': content });
			});
		});
	});

	describe('Canvas auto-merge (#309)', () => {
		const node = (id: string, x = 0, y = 0) =>
			({ id, type: 'file', file: `${id}.md`, x, y, width: 400, height: 400 });
		const canvasJson = (nodes: object[], edges: object[] = []) =>
			JSON.stringify({ nodes, edges }, null, '\t');

		async function setupSyncedCanvas(fitSync: FitSync, content: string) {
			localVault.setFile('board.canvas', content);
			await remoteVault.setFile('board.canvas', content);
			const remoteResult = await remoteVault.readFromSource();
			const localResult = await localVault.readFromSource();
			fitSync.fit.loadLocalStore(makeLocalStore({
				localShas: localResult.state,
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha,
			}));
		}

		it('independent node additions on both sides auto-merge without a clash file', async () => {
			const fitSync = createFitSync();
			const base = canvasJson([node('a')]);
			await setupSyncedCanvas(fitSync, base);

			localVault.setFile('board.canvas', canvasJson([node('a'), node('local')]));
			await remoteVault.setFile('board.canvas', canvasJson([node('a'), node('remote')]));

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			const files = localVault.getAllFilesAsRaw();
			expect(files).not.toHaveProperty('_fit/board.canvas');

			const merged = JSON.parse(files['board.canvas']);
			expect(merged.nodes.map((n: any) => n.id)).toEqual(expect.arrayContaining(['a', 'local', 'remote']));
		});

		it('a mixed-case .canvas path (Board.Canvas) still gets id-keyed node/edge auto-merge, not a generic key-conflict clash', async () => {
			// Regression test: mergeSpecForPath used to case-sensitively check
			// path.endsWith('.canvas'), disagreeing with detectSyncFormat's lowercased
			// match - a real file named Board.Canvas (case-insensitive filesystems allow
			// this) would get dispatched into the JSON-merge lane but silently receive
			// GENERIC_JSON_MERGE_SPEC instead of CANVAS_MERGE_SPEC, so two independent node
			// additions would clash on the shared "nodes" key instead of auto-merging.
			const fitSync = createFitSync();
			const base = canvasJson([node('a')]);
			localVault.setFile('Board.Canvas', base);
			await remoteVault.setFile('Board.Canvas', base);
			const remoteResult = await remoteVault.readFromSource();
			const localResult = await localVault.readFromSource();
			fitSync.fit.loadLocalStore(makeLocalStore({
				localShas: localResult.state,
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha,
			}));

			localVault.setFile('Board.Canvas', canvasJson([node('a'), node('local')]));
			await remoteVault.setFile('Board.Canvas', canvasJson([node('a'), node('remote')]));

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			const files = localVault.getAllFilesAsRaw();
			expect(files).not.toHaveProperty('_fit/Board.Canvas');
			const merged = JSON.parse(files['Board.Canvas']);
			expect(merged.nodes.map((n: any) => n.id)).toEqual(expect.arrayContaining(['a', 'local', 'remote']));
		});

		it('pushes the merged canvas to the remote on the next sync', async () => {
			const fitSync = createFitSync();
			await setupSyncedCanvas(fitSync, canvasJson([node('a')]));

			localVault.setFile('board.canvas', canvasJson([node('a'), node('local')]));
			await remoteVault.setFile('board.canvas', canvasJson([node('a'), node('remote')]));

			const first = await fitSync.sync(createMockNotice() as any);
			expect(first).toEqual(expect.objectContaining({ success: true, pendingPush: ['board.canvas'] }));
			await syncAndHandleResult(fitSync, createMockNotice());

			const local = localVault.getAllFilesAsRaw();
			expect(JSON.parse(local['board.canvas']).nodes.map((n: any) => n.id)).toEqual(
				expect.arrayContaining(['a', 'local', 'remote']));
			// Both sides hold the same merged canvas and nothing else.
			expect(remoteVault.getAllFilesAsRaw()).toEqual(local);
		});

		it('auto-merged canvas not added to pendingClashes', async () => {
			const fitSync = createFitSync();
			const base = canvasJson([node('a')]);
			await setupSyncedCanvas(fitSync, base);

			localVault.setFile('board.canvas', canvasJson([node('a'), node('local')]));
			await remoteVault.setFile('board.canvas', canvasJson([node('a'), node('remote')]));

			await syncAndHandleResult(fitSync, createMockNotice());
			expect(localStoreState.pendingClashes).not.toContain('board.canvas');
		});

		it('same-node conflict (both sides edit same id): falls back to _fit/ clash file', async () => {
			const fitSync = createFitSync();
			const base = canvasJson([node('a', 0, 0)]);
			await setupSyncedCanvas(fitSync, base);

			localVault.setFile('board.canvas', canvasJson([node('a', 100, 100)]));
			await remoteVault.setFile('board.canvas', canvasJson([node('a', 999, 999)]));

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			const files = localVault.getAllFilesAsRaw();
			expect(files).toHaveProperty('_fit/board.canvas');
			const local = JSON.parse(files['board.canvas']);
			expect(local.nodes[0]).toMatchObject({ id: 'a', x: 100, y: 100 });
		});

		it('invalid-UTF8 local content: falls back to _fit/ clash instead of aborting sync', async () => {
			const fitSync = createFitSync();
			const base = canvasJson([node('a')]);
			await setupSyncedCanvas(fitSync, base);

			const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]).buffer;
			localVault.setFile('board.canvas', FileContent.fromArrayBuffer(invalidUtf8, 'base64'));
			await remoteVault.setFile('board.canvas', canvasJson([node('a'), node('remote')]));

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			const files = localVault.getAllFilesAsRaw();
			expect(files).toHaveProperty('_fit/board.canvas');
			expect(localStoreState.pendingClashes).toContain('board.canvas');
		});

		it('edge additions from both sides auto-merge', async () => {
			const fitSync = createFitSync();
			const base = canvasJson([node('a'), node('b'), node('c')], []);
			await setupSyncedCanvas(fitSync, base);

			localVault.setFile('board.canvas', canvasJson(
				[node('a'), node('b'), node('c')],
				[{ id: 'e1', fromNode: 'a', fromSide: 'right', toNode: 'b', toSide: 'left' }]
			));
			await remoteVault.setFile('board.canvas', canvasJson(
				[node('a'), node('b'), node('c')],
				[{ id: 'e2', fromNode: 'b', fromSide: 'right', toNode: 'c', toSide: 'left' }]
			));

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			const merged = JSON.parse(localVault.getAllFilesAsRaw()['board.canvas']);
			expect(merged.edges.map((e: any) => e.id)).toEqual(expect.arrayContaining(['e1', 'e2']));
		});

		it('three-way merge resolves same-node position change vs remote addition without clash', async () => {
			// Discriminating case: local moved node 'a'; remote added node 'b' and left 'a' unchanged.
			// Two-way merge (no base) sees a@local != a@remote → conflict.
			// Three-way merge sees base_item == remote_item for 'a' → remote unchanged → local wins.
			const fitSync = createFitSync();

			// Sync 1: establish baseline so lastFetchedRemoteShas has the initial blob SHA.
			const initialCanvas = canvasJson([node('a', 0, 0)]);
			localVault.setFile('board.canvas', initialCanvas);
			await remoteVault.setFile('board.canvas', initialCanvas);
			await syncAndHandleResult(fitSync, createMockNotice());

			// Both sides diverge from the baseline.
			localVault.setFile('board.canvas', canvasJson([node('a', 100, 100)]));       // local: 'a' moved
			await remoteVault.setFile('board.canvas', canvasJson([node('a', 0, 0), node('b', 200, 200)])); // remote: 'b' added, 'a' untouched

			// Sync 2: three-way merge should resolve without a clash file.
			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			const files = localVault.getAllFilesAsRaw();
			expect(files).not.toHaveProperty('_fit/board.canvas');

			const merged = JSON.parse(files['board.canvas']);
			const nodeA = merged.nodes.find((n: { id: string }) => n.id === 'a');
			const nodeB = merged.nodes.find((n: { id: string }) => n.id === 'b');
			expect(nodeA).toMatchObject({ id: 'a', x: 100, y: 100 }); // local position wins (remote didn't change it)
			expect(nodeB).toMatchObject({ id: 'b' });                   // remote addition included
		});

		it('non-canvas files with clashes still go to _fit/ unaffected', async () => {
			const fitSync = createFitSync();
			localVault.setFile('note.md', 'local version');
			await remoteVault.setFile('note.md', 'original');
			const remoteResult = await remoteVault.readFromSource();
			const localResult = await localVault.readFromSource();
			fitSync.fit.loadLocalStore(makeLocalStore({
				localShas: localResult.state,
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha,
			}));

			localVault.setFile('note.md', 'local edits');
			await remoteVault.setFile('note.md', 'remote edits');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(localVault.getAllFilesAsRaw()).toHaveProperty('_fit/note.md');
			expect(localStoreState.pendingClashes).toContain('note.md');
		});

		it('an ordinary vault .json file auto-merges non-overlapping key additions (generic format:"json" default, not .canvas)', async () => {
			const fitSync = createFitSync();
			const base = '{"a":1}';
			localVault.setFile('data.json', base);
			await remoteVault.setFile('data.json', base);
			const remoteResult = await remoteVault.readFromSource();
			const localResult = await localVault.readFromSource();
			fitSync.fit.loadLocalStore(makeLocalStore({
				localShas: localResult.state,
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha,
			}));

			// Each side adds a different new top-level key — no shared key touched, so the
			// generic (no keyed-arrays) spec merges cleanly instead of clashing. See the test
			// below for the sibling case where a *pre-existing* shared key is edited on only
			// one side, which also merges - a scalar value difference only conflicts when
			// both sides actually diverged from base (see jsonMerge.test.ts for the isolated
			// 3-way-resolution coverage).
			localVault.setFile('data.json', '{"a":1,"b":"local"}');
			await remoteVault.setFile('data.json', '{"a":1,"c":"remote"}');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			expect(localVault.getAllFilesAsRaw()).toEqual({
				'data.json': expect.stringOfJson({ a: 1, b: 'local', c: 'remote' }),
			});
			expect(localStoreState.pendingClashes).not.toContain('data.json');
		});

		it('an ordinary vault .json file merges an edit to a pre-existing shared key alongside an unrelated new key from the other side', async () => {
			// Regression test: this is the scenario the feature actually advertises
			// ("concurrent edits to different top-level keys merge instead of clashing") -
			// distinct from the test above, which only ever exercised two brand-new key
			// additions. Editing an EXISTING shared key used to spuriously clash even when
			// the other side never touched it, because the merge engine's same-key branch
			// ignored base entirely (jsonMerge.ts, see docs/sync-logic.md § Semantic JSON
			// Merge for the fix).
			const fitSync = createFitSync();
			const base = '{"a":1}';
			localVault.setFile('data.json', base);
			await remoteVault.setFile('data.json', base);
			const remoteResult = await remoteVault.readFromSource();
			const localResult = await localVault.readFromSource();
			fitSync.fit.loadLocalStore(makeLocalStore({
				localShas: localResult.state,
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha,
			}));

			// Local edits the pre-existing key "a"; remote leaves "a" untouched but adds a
			// new key "c" of its own.
			localVault.setFile('data.json', '{"a":2}');
			await remoteVault.setFile('data.json', '{"a":1,"c":"remote"}');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			expect(localVault.getAllFilesAsRaw()).toEqual({
				'data.json': expect.stringOfJson({ a: 2, c: 'remote' }),
			});
			expect(localStoreState.pendingClashes).not.toContain('data.json');
		});

		it('an explicit format:"text" override makes a .canvas clash go to _fit/ instead of auto-merging', async () => {
			// Previously the .canvas → JSON-merge dispatch was hardcoded to `.endsWith('.canvas')`,
			// so .fitattributes.json could never override it. Format resolution is now generic
			// (Fit.resolveSyncFormat), so this override actually takes effect.
			const fitSync = createFitSync();
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({ 'board.canvas': { format: 'text' } }));
			const base = canvasJson([node('a')]);
			await setupSyncedCanvas(fitSync, base);

			localVault.setFile('board.canvas', canvasJson([node('a'), node('local')]));
			await remoteVault.setFile('board.canvas', canvasJson([node('a'), node('remote')]));

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// No JSON auto-merge attempted — line-based diff3 merge runs instead, and since
			// both sides changed the same line (the node array), it falls back to a clash.
			expect(localVault.getAllFilesAsRaw()).toHaveProperty('_fit/board.canvas');
			expect(localStoreState.pendingClashes).toContain('board.canvas');
		});

		it('format:"json" alone defaults to scope:"subset" for a protected .obsidian/ path (first pull creates the tracked fields)', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/graph.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);

			await remoteVault.setFile('.obsidian/graph.json', '{"colorGroups":[],"zoom":1}');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// No local file yet — first pull creates it containing exactly the tracked
			// fields (every key currently present in the remote blob, since scope:"subset"
			// is the default for a protected path once format resolves to "json").
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/graph.json': expect.stringOfJson({"colorGroups": [], "zoom": 1}),
			});
		});

		it('format:"json" + explicit scope:"full" IS eligible for a protected .obsidian/ path (whole-file structural merge)', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/graph.json":{"format":"json","scope":"full"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			const base = '{"colorGroups":[]}';
			localVault.setFile('.obsidian/graph.json', base);
			await remoteVault.setFile('.obsidian/graph.json', base);
			const remoteResult = await remoteVault.readFromSource();
			const localResult = await localVault.readFromSource();
			fitSync.fit.loadLocalStore(makeLocalStore({
				localShas: localResult.state,
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha,
			}));

			// Each side adds a different new top-level key — merges instead of clashing.
			localVault.setFile('.obsidian/graph.json', '{"colorGroups":[],"collapse":false}');
			await remoteVault.setFile('.obsidian/graph.json', '{"colorGroups":[],"zoom":1}');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/graph.json': expect.stringOfJson({ colorGroups: [], collapse: false, zoom: 1 }),
			});
		});

		it('format:"json" works as a real eligible format for an ordinary (non-protected) vault path, explicit config not just the filetype default', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{"config.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			const base = '{"a":1}';
			localVault.setFile('config.json', base);
			await remoteVault.setFile('config.json', base);
			const remoteResult = await remoteVault.readFromSource();
			const localResult = await localVault.readFromSource();
			fitSync.fit.loadLocalStore(makeLocalStore({
				localShas: localResult.state,
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha,
			}));

			// Each side adds a different new top-level key — merges instead of clashing.
			localVault.setFile('config.json', '{"a":1,"b":"local"}');
			await remoteVault.setFile('config.json', '{"a":1,"c":"remote"}');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'config.json': expect.stringOfJson({ a: 1, b: 'local', c: 'remote' }),
			});
		});
	});

	describe('scope: "subset" field-level masking', () => {
		it("FIT's own data.json syncs only denylist-safe fields — pat and sync bookkeeping never leak either direction", async () => {
			const ownDataPath = '.obsidian/plugins/fit-dev/data.json';
			const fitSync = createFitSync('.obsidian/plugins/fit-dev');
			localVault.setSyncHiddenFiles(true);
			// Simulates a bug or compromised device pushing pat alongside a safe field.
			await remoteVault.setFile(ownDataPath, '{"autoSync":"on","pat":"leaked-secret"}');

			await syncAndHandleResult(fitSync, createMockNotice());

			expect(localVault.getAllFilesAsRaw()).toEqual({
				[ownDataPath]: expect.stringOfJson({"autoSync": "on"}), // pat stripped on read, never written locally
			});

			// The real data.json shape: pat/localShas alongside the field the user just changed.
			const realLocalDataJson = JSON.stringify({
				pat: 'real-local-secret',
				localShas: { 'note.md': 'abc123' },
				autoSync: 'off',
			});
			localVault.setFile(ownDataPath, realLocalDataJson);

			await syncAndHandleResult(fitSync, createMockNotice());

			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				// pat/localShas never pushed; remote's earlier leaked pat is dropped too.
				[ownDataPath]: expect.stringOfJson({"autoSync": "off"}),
			});
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[ownDataPath]: realLocalDataJson, // untouched by the push itself
			});
		});

		it('remote widening the mask over a field local already holds with another value clashes instead of overwriting local', async () => {
			// The field was untracked at the last sync, so local's value was never synced and a
			// pull would lose it: remote's copy goes to _fit/ and local is kept.
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice());
			// A local-only (untracked) field, then a sync that settles the baseline.
			localVault.setFile('.obsidian/appearance.json', JSON.stringify({ theme: 'dark', windowWidth: 1200 }));
			await syncAndHandleResult(fitSync, createMockNotice());

			// Remote starts tracking windowWidth with another value; local is unchanged since.
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark","windowWidth":1500}');
			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({
				success: true,
				clash: [expect.objectContaining({ path: '.obsidian/appearance.json' })],
			}));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent, // the rules file, untouched
				'.obsidian/appearance.json': expect.stringOfJson({ theme: 'dark', windowWidth: 1200 }), // local kept
				'_fit/.obsidian/appearance.json': expect.stringOfJson({ theme: 'dark', windowWidth: 1500 }), // remote's copy
			});
		});

		it('remote widening the mask over a field local already holds with the same value syncs without a clash', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice());
			localVault.setFile('.obsidian/appearance.json', JSON.stringify({ theme: 'dark', windowWidth: 1200 }));
			await syncAndHandleResult(fitSync, createMockNotice());

			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark","windowWidth":1200}');
			const commitBefore = remoteVault.getCommitSha();
			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({ success: true, clash: [] }));
			expect(remoteVault.getCommitSha()).toBe(commitBefore); // nothing redundant pushed
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent, // the rules file, untouched
				'.obsidian/appearance.json': expect.stringOfJson({ theme: 'dark', windowWidth: 1200 }), // already equal to remote's value, so unchanged
				// no _fit/ copy: equal values are not a conflict
			});
		});

		it('a subset path under an unlistable folder still syncs and is not reported as unscanned', async () => {
			// The subset lane reads local content by path, never through the scan, so the folder
			// being unlistable hides nothing from it.
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice());
			localVault.setFile('.obsidian/appearance.json', JSON.stringify({ theme: 'dark', windowWidth: 1200 }));
			await syncAndHandleResult(fitSync, createMockNotice());
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			localVault.setUnlistablePaths(['.obsidian']);
			const notice = createMockNotice();

			await syncAndHandleResult(fitSync, notice);

			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent, // the rules file, untouched
				'.obsidian/appearance.json': expect.stringOfJson({ theme: 'light', windowWidth: 1200 }), // pulled despite the unlistable folder, untracked windowWidth kept
			});
			expect(notice._calls.at(-1)).toEqual({ method: 'setMessage', args: ['Sync successful'] }); // no unscanned-paths warning
		});

		it('a failed read of the previous remote blob skips a remote-only subset edit instead of clashing, and the next sync pulls it', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice());
			localVault.setFile('.obsidian/appearance.json', JSON.stringify({ theme: 'dark', windowWidth: 1200 }));
			await syncAndHandleResult(fitSync, createMockNotice());

			// An ordinary remote edit of the already-tracked field, while the base blob read fails once.
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			remoteVault.setFailure(new Error('network down'), 'readBlob', { persistent: true });
			const failedResult = await syncAndHandleResult(fitSync, createMockNotice());
			remoteVault.clearFailure('readBlob');

			expect(failedResult).toEqual(expect.objectContaining({ success: true, clash: [] }));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent, // the rules file, untouched
				'.obsidian/appearance.json': expect.stringOfJson({ theme: 'dark', windowWidth: 1200 }), // skipped, not overwritten
				// no _fit/ copy: skipping is not a clash
			});

			const retryResult = await syncAndHandleResult(fitSync, createMockNotice());

			expect(retryResult).toEqual(expect.objectContaining({ success: true, clash: [] }));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent, // the rules file, untouched
				'.obsidian/appearance.json': expect.stringOfJson({ theme: 'light', windowWidth: 1200 }), // pulled once the read works, untracked windowWidth kept
			});
		});

		it('a previous remote blob that no longer exists (404) clashes a remote-only subset edit instead of skipping forever', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice());
			localVault.setFile('.obsidian/appearance.json', JSON.stringify({ theme: 'dark', windowWidth: 1200 }));
			await syncAndHandleResult(fitSync, createMockNotice());
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			remoteVault.setFailure(Object.assign(new Error('Not Found'), { status: 404 }), 'readBlob', { persistent: true });

			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({
				success: true,
				clash: [expect.objectContaining({ path: '.obsidian/appearance.json' })],
			}));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent, // the rules file, untouched
				'.obsidian/appearance.json': expect.stringOfJson({ theme: 'dark', windowWidth: 1200 }), // local kept
				'_fit/.obsidian/appearance.json': expect.stringOfJson({ theme: 'light', windowWidth: 1200 }), // remote's copy
			});
		});

		it('push: only the changed tracked field is pushed, an untracked local field is never sent', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');

			await syncAndHandleResult(fitSync, createMockNotice());
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/appearance.json': expect.stringOfJson({"theme": "dark"}), // first pull creates the file
			});

			// Untracked (local-only) field added alongside the tracked field's change.
			const trackedEdit = { theme: 'light' };
			const untrackedField = { windowWidth: 1200 };
			localVault.setFile('.obsidian/appearance.json', JSON.stringify({ ...trackedEdit, ...untrackedField }));

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/appearance.json': expect.stringOfJson(trackedEdit), // windowWidth never left the device
			});
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/appearance.json': expect.stringOfJson({ ...trackedEdit, ...untrackedField }), // untouched by the push itself
			});
		});

		it('pull: a remote change to the tracked field overlays onto local, an untracked local field survives', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice());

			// Untracked field, no opinion from remote.
			const untrackedField = { windowWidth: 1200 };
			localVault.setFile('.obsidian/appearance.json', JSON.stringify({ theme: 'dark', ...untrackedField }));
			await syncAndHandleResult(fitSync, createMockNotice()); // also pushes the unchanged tracked field

			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				// new tracked value from remote, untracked field preserved from local
				'.obsidian/appearance.json': expect.stringOfJson({ theme: 'light', ...untrackedField }),
			});
			expect(localStoreState.pendingClashes).not.toContain('.obsidian/appearance.json');
		});

		it('deleting a tracked scope:"subset" path locally propagates the deletion to remote instead of self-healing via re-pull', async () => {
			// resolveSubsetScopePath's `localText === null` branch (fitSync.ts) now checks
			// priorRawSha before assuming first contact - a confirmed prior baseline means this
			// is a real deletion, mirroring the baseline-presence diff every other tracked path
			// category already gets from compareFileStates. See
			// docs/sync-scenario-matrix.md's scope:"subset" delete row for the comparison against
			// format:"text" .obsidian/ paths.
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // establishes a real, confirmed baseline

			localVault.deleteFile('.obsidian/appearance.json'); // user deletes the local file
			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(remoteVault.getAllFilesAsRaw()).toEqual({ [FITATTRIBUTES_PATH]: fitAttributesContent });

			// No resurrection on a further sync - remote's copy is really gone, not just observed absent.
			const followUp = await syncAndHandleResult(fitSync, createMockNotice());
			expect(followUp).toEqual(expect.objectContaining({ success: true }));
			expect(localVault.getAllFilesAsRaw()).toEqual({ [FITATTRIBUTES_PATH]: fitAttributesContent });
		});

		it('deleting a tracked scope:"subset" path locally while remote concurrently edits the tracked field clashes instead of silently deleting remote\'s edit', async () => {
			// Same shape as the ordinary-path/format:"text" both-changed clash (resolveAllChanges'
			// generic branch treats any local/remote change-type combination identically - see
			// docs/sync-scenario-matrix.md's ordinary-path clash row) - a local delete concurrent
			// with a remote edit must not resolve as an unconditional push-delete, or remote's
			// edit is silently destroyed with no clash and no record.
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // establishes a real, confirmed baseline

			localVault.deleteFile('.obsidian/appearance.json'); // user deletes the local file
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"sepia"}'); // remote concurrently edits the tracked field
			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({
				success: true,
				clash: expect.arrayContaining([expect.objectContaining({ path: '.obsidian/appearance.json' })]),
			}));
			// Whole object, not just the one path - proves remote's edit survives without
			// asserting anything else was left untouched separately.
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				'.obsidian/appearance.json': '{"theme":"sepia"}', // Remote's edit survives - not silently deleted.
				[FITATTRIBUTES_PATH]: fitAttributesContent,
			});
		});

		/** A json `scope:"subset"` `.obsidian/appearance.json` that has synced once from remote `{"theme":"dark"}`. Returns the rules file content. */
		async function givenSyncedSubsetAppearance(fitSync: FitSync) {
			const rules = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, rules);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncWithNotice(fitSync);
			return rules;
		}

		it('does not push a scope:"subset" edit over another device\'s mid-sync push of the same file (#453)', async () => {
			// The subset lane pushes before the main push, and the main push expects the subset
			// commit, so the subset push needs the same guard or neither push would catch the race.
			const fitSync = createFitSync();
			const rules = await givenSyncedSubsetAppearance(fitSync);
			localVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			remoteVault.onceBeforeApplyChanges = () => remoteVault.pushFromOtherDevice('.obsidian/appearance.json', '{"theme":"sepia"}');

			const result = await fitSync.sync(createMockNotice() as any);

			expect(result).toEqual({
				success: false,
				error: expect.objectContaining({ type: 'remote_changed' }),
			});
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: rules,                     // untouched
				'.obsidian/appearance.json': '{"theme":"sepia"}', // the other device's push, not overwritten
			});
		});

		it('a baselined subset file whose local read fails is left alone this sync, not deleted from the remote', async () => {
			const fitSync = createFitSync();
			const rules = await givenSyncedSubsetAppearance(fitSync);
			localVault.setUnreadableFiles(['.obsidian/appearance.json']);

			const { result, notice } = await syncWithNotice(fitSync);

			expectCleanSync(result);
			expectFinalNotice(notice, /^Sync incomplete[\s\S]*couldn't be read locally[\s\S]*• \.obsidian\/appearance\.json/);
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: rules, // untouched
				'.obsidian/appearance.json': '{"theme":"dark"}', // not deleted: the file is still there, only unreadable
			});
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: rules, // untouched
				'.obsidian/appearance.json': expect.stringOfJson({ theme: 'dark' }), // untouched
			});
		});

		it('an opaque format:"text" pull over a local file whose read fails clashes instead of overwriting it', async () => {
			const fitSync = createFitSync();
			const rules = '{".obsidian/appearance.json":{"format":"text"}}';
			localVault.setFile(FITATTRIBUTES_PATH, rules);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.applyChanges([
				{ path: '.obsidian/appearance.json', content: FileContent.fromPlainText('{"theme":"dark"}') },
			], []);
			await syncWithNotice(fitSync); // 1st: observes remote content
			await syncWithNotice(fitSync); // 2nd: establishes the tracked baseline
			localVault.setFile('.obsidian/appearance.json', JSON.stringify({ theme: 'dark', windowWidth: 1200 }));
			await syncWithNotice(fitSync); // Opaque push of the untracked field
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"light"}'); // Masked subset pushed elsewhere
			localVault.setUnreadableFiles(['.obsidian/appearance.json']);

			const { result } = await syncWithNotice(fitSync);

			expect(result).toEqual(expect.objectContaining({
				success: true,
				clash: [{ path: '.obsidian/appearance.json', localState: 'MODIFIED', remoteOp: 'MODIFIED' }],
			}));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: rules, // untouched
				'.obsidian/appearance.json': expect.stringOfJson({ theme: 'dark', windowWidth: 1200 }), // untouched: an opaque pull would have dropped windowWidth
				'_fit/.obsidian/appearance.json': expect.stringOfJson({ theme: 'light' }), // remote's copy, for the user to merge
			});
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: rules,
				'.obsidian/appearance.json': '{"theme":"light"}', // untouched
			});
		});

		it('a baselined subset file deleted locally is still deleted from the remote', async () => {
			const fitSync = createFitSync();
			const rules = await givenSyncedSubsetAppearance(fitSync);
			localVault.deleteFile('.obsidian/appearance.json');

			await syncWithNotice(fitSync);

			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: rules, // untouched
				// '.obsidian/appearance.json' absent: confirmed gone locally, so the deletion is pushed
			});
		});

		it('cross-device rule disagreement: an opaque format:"text" pull that would drop an untracked local field is caught and overlaid instead, even with no remote .fitattributes.json at all', async () => {
			// Full mechanism: docs/sync-logic.md § .fitattributes.json, "Cross-device rule
			// disagreement". This variant has no remote .fitattributes.json entry at all — the
			// case a naive rule comparison can't catch, since there's nothing to compare against.
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"text"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);

			await remoteVault.applyChanges([
				{ path: '.obsidian/appearance.json', content: FileContent.fromPlainText('{"theme":"dark"}') },
			], []);
			await syncAndHandleResult(fitSync, createMockNotice()); // 1st: observes remote content, caches SHA only
			await syncAndHandleResult(fitSync, createMockNotice()); // 2nd: reconciles, establishes tracked baseline

			// Local adds a field remote (and remote's .fitattributes.json, which never
			// exists in this test) has no opinion on, then pushes it up normally — under
			// format:"text" this is just an opaque whole-file push, nothing masked yet.
			const untrackedField = { windowWidth: 1200 };
			localVault.setFile('.obsidian/appearance.json', JSON.stringify({ theme: 'dark', ...untrackedField }));
			await syncAndHandleResult(fitSync, createMockNotice());
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/appearance.json': expect.stringOfJson({ theme: 'dark', ...untrackedField }), // opaque push landed whole
			});

			// Simulates another device/process pushing a masked subset directly — remote's
			// own .fitattributes.json is still never written, only the tracked field
			// changes and "windowWidth" disappears from the blob entirely.
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			// windowWidth survives — an opaque pull would have overwritten local with just
			// '{"theme":"light"}', losing it.
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/appearance.json': expect.stringOfJson({ theme: 'light', ...untrackedField }),
			});
		});

		it('single-device rule evolution: switching a path from scope:"subset" to format:"text" does not lose an untracked field on the next pull', async () => {
			// Same mechanism as the cross-device test above (content-based, not rule-based),
			// triggered differently: no disagreement between devices at pull time - both
			// currently agree the path is format:"text" - but remote's blob predates that
			// agreement, still shaped by the scope:"subset" rule this path used to have, so
			// it never received "windowWidth". needsMaskedOverlayForPull doesn't care why
			// remote's blob is a subset of local's fields, only that it is.
			const fitSync = createFitSync();
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({}));
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // pulls tracked field only
			const untrackedField = { windowWidth: 1200 };
			localVault.setFile('.obsidian/appearance.json', JSON.stringify({ theme: 'dark', ...untrackedField }));
			await syncAndHandleResult(fitSync, createMockNotice()); // pushes masked - windowWidth stays local-only

			// Switch to format:"text" - no file edit, nothing else changed, so this sync is quiet.
			const textRule = JSON.stringify({ '.obsidian/appearance.json': { format: 'text' } });
			localVault.setFile(FITATTRIBUTES_PATH, textRule);
			await syncAndHandleResult(fitSync, createMockNotice());

			// Remote pushes a change to the same (previously tracked) field - its blob has
			// never included windowWidth, since subset-lane pushes never sent it.
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			await syncAndHandleResult(fitSync, createMockNotice());

			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: textRule,
				'.obsidian/appearance.json': expect.stringOfJson({ theme: 'light', ...untrackedField }),
			});
		});

		// No "different tracked fields, clean auto-merge" test: GENERIC_JSON_MERGE_SPEC
		// conflicts on any shared scalar key with differing values regardless of base (only
		// brand-new key additions merge — src/util/jsonMerge.ts), and subset's tracked fields
		// only grow via remote content, so a local edit can't produce that addition case.
		// Both-changed realistically always clashes here — see the test below.
		it('falls back to a _fit/ clash when local and remote change the same tracked field differently', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice());

			const untrackedField = { windowWidth: 1200 };
			const localEdit = { theme: 'light', ...untrackedField };
			localVault.setFile('.obsidian/appearance.json', JSON.stringify(localEdit));
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"sepia"}');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/appearance.json': expect.stringOfJson(localEdit), // untouched — nothing auto-applied
				// full comparable preview: remote's tracked value overlaid onto local's untracked field
				'_fit/.obsidian/appearance.json': expect.stringOfJson({ theme: 'sepia', ...untrackedField }),
			});
			expect(localStoreState.pendingClashes).toContain('.obsidian/appearance.json');
		});

		it('a tracked field whose value is a nested object clashes correctly instead of being silently masked as in-sync', async () => {
			// Regression test: stableStringify used to build its "stable" serialization via
			// JSON.stringify(obj, Object.keys(obj).sort()) - an array replacer, which
			// JSON.stringify applies at EVERY nesting level, not just the top level. A
			// nested object's own keys were filtered against the outer object's key list
			// and silently dropped (JSON.stringify({config:{mode:'x'}}, ['config']) ===
			// '{"config":{}}'). Both local's and remote's masked view collapsed to the same
			// "{config:{}}" regardless of what was actually inside, so the masked-equality
			// shortcut wrongly reported "in sync" even though the two sides had genuinely
			// different values for the tracked field - a silent, permanent divergence with
			// no clash, no notice, nothing pushed or pulled.
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"config":{"mode":"original"}}');
			await syncAndHandleResult(fitSync, createMockNotice());

			localVault.setFile('.obsidian/appearance.json', '{"config":{"mode":"local-edit"}}');
			await remoteVault.setFile('.obsidian/appearance.json', '{"config":{"mode":"remote-edit"}}');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({
				success: true,
				clash: expect.arrayContaining([expect.objectContaining({ path: '.obsidian/appearance.json' })]),
			}));
			expect(localStoreState.pendingClashes).toContain('.obsidian/appearance.json');
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/appearance.json': expect.stringOfJson({ config: { mode: 'local-edit' } }), // untouched
				'_fit/.obsidian/appearance.json': expect.stringOfJson({ config: { mode: 'remote-edit' } }),
			});
		});

		it('a path switching from format:"text" into scope:"subset" with matching content does not spuriously push', async () => {
			// Regression test: localShas[path] means "raw file bytes SHA" under format:"text"
			// but "masked-projection SHA" under scope:"subset" — a stale baseline from the
			// other scheme must never cause a real content match to look like a change.
			const fitSync = createFitSync();
			const textAttributesContent = '{".obsidian/appearance.json":{"format":"text"}}';
			localVault.setFile(FITATTRIBUTES_PATH, textAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			// Onboarding a never-before-seen .obsidian/ path takes two syncs (first only
			// observes the remote SHA via protectedPathShas; reconciliation lands next sync).
			await syncAndHandleResult(fitSync, createMockNotice());
			await syncAndHandleResult(fitSync, createMockNotice());
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: textAttributesContent,
				'.obsidian/appearance.json': '{"theme":"dark"}', // pulled from remote, onboarding complete
			});

			// Flip to scope:"subset" — local and remote already agree on the tracked field.
			const jsonAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, jsonAttributesContent);
			const remoteBefore = remoteVault.getAllFilesAsRaw();

			const result = await syncAndHandleResult(fitSync, createMockNotice());

			// Only .fitattributes.json's own content should have moved — appearance.json
			// untouched on either side, nothing stray added or dropped.
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				...remoteBefore,
				[FITATTRIBUTES_PATH]: jsonAttributesContent,
			});
			expect(result).toEqual(expect.objectContaining({ success: true }));
			// .fitattributes.json itself legitimately needs pushing (its content just changed
			// in this test step) — appearance.json must not appear anywhere in either group.
			const allChangedPaths = result.success ? result.changeGroups.flatMap(g => g.changes.map(c => c.path)) : [];
			expect(allChangedPaths).not.toContain('.obsidian/appearance.json');
		});

		it('first sync ever with pre-existing conflicting content on both sides clashes without a spurious merge attempt changing the outcome', async () => {
			// Regression test for a refactor-introduced concern, checked and confirmed safe:
			// the old code had an explicit "genuine first sync" branch that skipped merge-attempt
			// entirely and went straight to clash. The compareFileStates/resolveAllChanges-based
			// classification (see docs/sync-logic.md § .fitattributes.json, Architecture note)
			// routes this through the generic both-changed branch instead, which does attempt a
			// merge first. Confirmed empirically (not just reasoned) that mergeJson with a null
			// base is conservative enough that this never changes the outcome — still a clash.
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			// Local's pre-existing content lacks the tracked field entirely — the shape most
			// likely to tempt a null-base merge into treating remote's field as a clean addition
			// rather than a conflict.
			localVault.setFile('.obsidian/appearance.json', '{"windowWidth":1200}');
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');

			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({
				success: true,
				clash: expect.arrayContaining([expect.objectContaining({ path: '.obsidian/appearance.json' })]),
			}));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/appearance.json': '{"windowWidth":1200}', // untouched by the clash
				'_fit/.obsidian/appearance.json': expect.stringOfJson({"windowWidth": 1200, "theme": "dark"}), // clash preview
			});
		});

		it('surfaces a subset-scope push in the sync result changeGroups, not just the log', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // first pull, creates the local file

			localVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({
				success: true,
				changeGroups: expect.arrayContaining([
					expect.objectContaining({
						heading: 'Remote file updates:',
						changes: [{ path: '.obsidian/appearance.json', type: 'MODIFIED' }],
					}),
				]),
			}));
		});

		it('surfaces a subset-scope clash in the sync result clash array, not just pendingClashes', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice());

			localVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"sepia"}');
			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({
				success: true,
				clash: expect.arrayContaining([expect.objectContaining({ path: '.obsidian/appearance.json' })]),
			}));
		});

		it('Explain flags an edited subset-scope path as an unconfirmed possible change, network-free', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // first pull, establishes baseline

			// Edit an untracked field only — Explain can't tell this apart from a tracked-field
			// edit without a live remote fetch, so it must still flag the path (never a false
			// negative), just with honest "unconfirmed" wording rather than claiming certainty.
			localVault.setFile('.obsidian/appearance.json', '{"theme":"dark","windowWidth":1200}');

			const explanation = await fitSync.explainStatus();

			expect(explanation).toEqual(expect.objectContaining({
				kind: 'issues',
				sections: expect.arrayContaining([
					expect.objectContaining({
						heading: expect.stringContaining('unconfirmed'),
						items: [expect.objectContaining({ path: '.obsidian/appearance.json' })],
					}),
				]),
			}));
		});

		it('Explain does not flag a subset-scope path that has not changed since last sync', async () => {
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice());

			const explanation = await fitSync.explainStatus();

			expect(explanation).toEqual(expect.objectContaining({ kind: 'ok' }));
		});

		it('Explain never flags an untracked .obsidian/ json path that has no remote baseline, regardless of local content', async () => {
			// Regression test: every .obsidian/*.json path defaults to format:"json"/scope:"subset"
			// whether or not it's actually git-mask tracked. A local-only file that was never
			// pushed (no remote content ever observed for it) has no baseline to compare
			// against at all — that means "untracked, nothing to sync," not "possibly changed."
			const fitSync = createFitSync();
			localVault.setSyncHiddenFiles(true);
			localVault.setFile('.obsidian/workspace.json', '{"main":{}}');
			localVault.setFile('.obsidian/community-plugins.json', '["dataview"]');
			await syncAndHandleResult(fitSync, createMockNotice());

			const explanation = await fitSync.explainStatus();

			expect(explanation).toEqual(expect.objectContaining({ kind: 'ok' }));
		});

		it('a synced-only subset-scope push updates lastFetchedCommitSha to the new commit', async () => {
			// Regression test: syncSubsetScopePaths pushes via its own remoteVault.applyChanges
			// call, creating a real new commit — but when the normal pipeline has nothing of its
			// own to push this sync, executeSync's fallback must use that commit SHA, not the
			// one fetched before the subset lane ran, or Explain Sync Status would keep showing
			// the old commit despite a real, successful push.
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // first pull, establishes baseline

			localVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // subset-only push, no normal-pipeline changes

			const { commitSha: actualHeadCommitSha } = await remoteVault.readFromSource();
			expect(localStoreState.lastFetchedCommitSha).toBe(actualHeadCommitSha);
		});

		it('a subset-scope push retries once a rate-limited failure clears, instead of silently treating itself as synced', async () => {
			// Regression test: syncSubsetScopePaths must not advance localShas[path] for a
			// 'push' action that was rate-limited — ApplyChangesResult's documented contract
			// says a rate-limited path must not advance the baseline. Asserting only that
			// remote content is unchanged right after the failed push wouldn't distinguish a
			// correct implementation from a broken one — the fake vault's rate-limit
			// simulation blocks the write either way — so this checks the one thing that
			// actually falsifies a baseline-advanced-anyway bug: a later sync retrying
			// successfully once the failure clears.
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice());
			localVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			remoteVault.setRateLimitedPaths(['.obsidian/appearance.json']);
			await syncAndHandleResult(fitSync, createMockNotice());
			remoteVault.setRateLimitedPaths([]);

			await syncAndHandleResult(fitSync, createMockNotice());

			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent, // untouched by any of this
				'.obsidian/appearance.json': expect.stringOfJson({"theme": "light"}), // pushed successfully once the rate limit cleared
			});
		});

		it('a subset-scope pull retries once a local write failure clears, instead of silently treating itself as synced', async () => {
			// Regression test: syncSubsetScopePaths discarded LocalVault.applyChanges' returned
			// failedPaths entirely — a local write failure would still advance
			// lastFetchedRemoteShas/localShas as if the pull had landed, permanently losing the
			// remote update with no retry. Only a later successful retry actually distinguishes
			// this from the bug (see the rate-limited push test above for the same reasoning).
			//
			// Can't use a brand-new (never-synced-locally) path here: that pull kind is
			// unconditional whenever the local file is absent (see resolveSubsetScopePath's
			// `localText === null` branch), so it self-heals regardless of whether this fix
			// exists — it wouldn't exercise the baseline-protection logic under test. Needs an
			// existing local file, which runs into a second fake-specific wrinkle: FakeLocalVault
			// reuses its write-failure hook inside readFromSource's own scan (so other tests can
			// simulate a scan failure) as well as inside applyChanges' write loop — the same hook
			// fires once for each. A call-count gate lets the scan (1st call) succeed and only
			// the actual write (2nd call) fail, isolating the applyChanges failure this test needs.
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // first pull, establishes baseline
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			let appearanceJsonWriteCalls = 0;
			localVault.setMockWriteFile(async (path) => {
				if (path !== '.obsidian/appearance.json') return;
				appearanceJsonWriteCalls++;
				if (appearanceJsonWriteCalls === 2) throw new Error('EACCES: permission denied'); // 1st call is the scan, 2nd is the actual write
			});
			await syncAndHandleResult(fitSync, createMockNotice());
			localVault.setMockWriteFile(null);

			await syncAndHandleResult(fitSync, createMockNotice());

			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent, // untouched by any of this
				'.obsidian/appearance.json': expect.stringOfJson({"theme": "light"}), // pulled successfully once the write failure cleared
			});
		});

		it('a pure remote-only field removal pulls cleanly instead of clashing, with zero local edits', async () => {
			// Regression test: a scheme that derives localChanged from trackedFields
			// re-computed against the CURRENT remote content each sync would misclassify a
			// remote-only field drop as local-changed (trackedFields shrinks, so its hash
			// moves, even with zero local edits) and spuriously clash a clean pull. The raw
			// whole-file SHA of LOCAL content only (see docs/sync-logic.md § Baseline model
			// for scope:"subset") is independent of remote's field set and can't hit this —
			// confirming that here rather than trusting the reasoning alone.
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark","accent":"blue"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // establishes baseline, both fields tracked

			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}'); // remote drops "accent", zero local edits
			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect(result).toEqual(expect.objectContaining({ success: true, clash: [] }));
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent, // untouched by any of this
				// Clean pull, no _fit/ clash. "accent" survives locally — a field dropping out of
				// trackedFields means "no longer tracked," not "delete it": overlayMask only ever
				// sets keys present in remote's current tracked view, never deletes a local field.
				'.obsidian/appearance.json': expect.stringOfJson({"theme": "dark", "accent": "blue"}),
			});
		});

		it('a resolved subset-scope clash (deleted _fit/ copy + local edit) is picked up as resolved and pushes local\'s edit', async () => {
			// Was a real, unfixed gap (docs/sync-logic.md § Known limitations of the
			// scope:"subset" lane): the 'clash' branch in syncSubsetScopePaths never updated
			// localShas/lastFetchedRemoteShas, so the next sync's resolveSubsetScopePath re-derived
			// localChanged/remoteChanged against the SAME stale pre-conflict baseline and reached the
			// same both-changed conclusion again — re-clashing even after the user deleted _fit/<path>
			// and committed to a specific local edit, which every other clash-resolution path in this
			// codebase treats as an unambiguous resolution signal. Fixed by running Phase 0 (which
			// detects the _fit/ deletion) before syncSubsetScopePaths, and having
			// resolveSubsetScopePath push local's masked view unconditionally for a path Phase 0 just
			// resolved, instead of re-deriving against the stale baseline.
			const fitSync = createFitSync();
			const fitAttributesContent = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // establishes baseline

			localVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"purple"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // both changed -> clashes to _fit/
			expect(localStoreState.pendingClashes).toContain('.obsidian/appearance.json');

			// User resolves it the normal way: delete the _fit/ copy, commit to local's edit.
			localVault.deleteFile('_fit/.obsidian/appearance.json');
			await syncAndHandleResult(fitSync, createMockNotice());

			// Resolved: no longer pending, local's edit pushed to remote, _fit/ copy stays gone.
			expect(localStoreState.pendingClashes).not.toContain('.obsidian/appearance.json');
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/appearance.json': '{"theme":"light"}', // local's edit, untouched
			});
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent,
				'.obsidian/appearance.json': expect.stringOfJson({"theme": "light"}), // local's edit pushed
			});
		});

		it('a pending self-clash on .fitattributes.json does not corrupt routing for another masked path clashing in the same sync', async () => {
			// Structural claim (docs/sync-logic.md § .fitattributes.json, "Self-clash"): local's
			// live config always governs local's own decisions, remote's committed blob is
			// fetched independently for the remote side, and neither ever consults
			// _fit/.fitattributes.json's clash copy - so .fitattributes.json being mid-clash on
			// itself must not affect how any other path's masked routing resolves. Exercises
			// both at once: .fitattributes.json clashes as an ordinary whole file (nothing
			// masked-aware about its own sync), while .obsidian/appearance.json's masked field
			// clashes in that same sync and resolves exactly as it would with no self-clash
			// happening at all.
			const fitSync = createFitSync();
			const baseFitAttributes = '{".obsidian/appearance.json":{"format":"json"}}';
			localVault.setFile(FITATTRIBUTES_PATH, baseFitAttributes);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"dark"}');
			await syncAndHandleResult(fitSync, createMockNotice()); // establishes both baselines

			// Diverge .fitattributes.json itself on both sides via a THIRD path's rule (not
			// appearance.json's own, which stays identical both sides - isolating this
			// self-clash mechanism from cross-device rule disagreement on appearance.json
			// itself). A shared key with genuinely different values, not just distinct key
			// additions, is required to force a real clash instead of a clean auto-merge
			// (GENERIC_JSON_MERGE_SPEC only clashes on a shared-key value conflict - see
			// "falls back to a _fit/ clash..." above).
			const localFitAttributesV2 = JSON.stringify({
				'.obsidian/appearance.json': { format: 'json' },
				'.obsidian/dummy.json': { format: 'text' },
			});
			const remoteFitAttributesV2 = JSON.stringify({
				'.obsidian/appearance.json': { format: 'json' },
				'.obsidian/dummy.json': { format: 'json', scope: 'full' },
			});
			localVault.setFile(FITATTRIBUTES_PATH, localFitAttributesV2);
			await remoteVault.setFile(FITATTRIBUTES_PATH, remoteFitAttributesV2);
			// appearance.json's tracked field also changes on both sides in the same sync.
			localVault.setFile('.obsidian/appearance.json', '{"theme":"light"}');
			await remoteVault.setFile('.obsidian/appearance.json', '{"theme":"purple"}');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({
				success: true,
				clash: expect.arrayContaining([
					expect.objectContaining({ path: FITATTRIBUTES_PATH }),
					expect.objectContaining({ path: '.obsidian/appearance.json' }),
				]),
			}));
			expect(localStoreState.pendingClashes).toContain(FITATTRIBUTES_PATH);
			expect(localStoreState.pendingClashes).toContain('.obsidian/appearance.json');
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: localFitAttributesV2, // ordinary whole-file clash - local's edit untouched
				[`_fit/${FITATTRIBUTES_PATH}`]: remoteFitAttributesV2, // remote's version saved for comparison
				'.obsidian/appearance.json': '{"theme":"light"}', // local's edit untouched
				'_fit/.obsidian/appearance.json': expect.stringOfJson({"theme": "purple"}), // masked clash preview, unaffected by the self-clash above
			});
		});
	});
	describe('.fitattributes.json validation', () => {
		it('surfaces a visible warning Notice when .fitattributes.json is malformed', async () => {
			// .fitattributes.json is a load-bearing config file — a malformed file must not
			// fail silently (log-only).
			const fitNoticeSpy = vi.spyOn(FitNotice.prototype, 'show').mockImplementation(() => {});
			const fitSync = createFitSync();
			localVault.setFile(FITATTRIBUTES_PATH, '{not valid json');

			await syncAndHandleResult(fitSync, createMockNotice());

			expect(fitNoticeSpy).toHaveBeenCalled();
			fitNoticeSpy.mockRestore();
		});

		it('surfaces a visible warning for a .fitattributes.json entry targeting a non-configurable path (own data.json), but only drops that one entry — other valid entries keep working', async () => {
			const fitNoticeSpy = vi.spyOn(FitNotice.prototype, 'show').mockImplementation(() => {});
			const fitSync = createFitSync('.obsidian/plugins/fit-dev');
			const ownDataPath = '.obsidian/plugins/fit-dev/data.json';
			// A well-formed rule, format/scope both valid values — the file parses fine on
			// its own. It's still warned about because this specific path isn't
			// configurable (forced internally regardless). Bundled with an otherwise-valid
			// entry for a real path to prove that one keeps working — unlike a genuinely
			// malformed (unparseable) file, this isn't whole-file blast radius.
			const fitAttributesContent = JSON.stringify({
				[ownDataPath]: { format: 'json', scope: 'full' },
				'.obsidian/graph.json': { format: 'text' },
			});
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/graph.json', 'graph content');

			// .obsidian/ path activation is a two-sync pattern: the first sync detects the
			// remote content and records it (protectedRemote bucket, not yet applied); the
			// second sync's pre-sync reconcile step is what actually pulls it.
			await syncAndHandleResult(fitSync, createMockNotice());
			await syncAndHandleResult(fitSync, createMockNotice());

			expect(fitNoticeSpy).toHaveBeenCalled();
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent, // on disk unchanged — only the in-memory parse drops the entry
				'.obsidian/graph.json': 'graph content', // unaffected, syncs normally
			});
			fitNoticeSpy.mockRestore();
		});

		it('drops only an invalid rule and names it in the warning, while every other rule keeps working', async () => {
			const fitNoticeSpy = vi.spyOn(FitNotice.prototype, 'show').mockImplementation(() => {});
			const fitSync = createFitSync();
			const fitAttributesContent = JSON.stringify({
				'.obsidian/bad.json': { format: 'yaml' },
				'.obsidian/graph.json': { format: 'text' },
			});
			localVault.setFile(FITATTRIBUTES_PATH, fitAttributesContent);
			localVault.setSyncHiddenFiles(true);
			await remoteVault.setFile('.obsidian/graph.json', 'graph content');

			// Two syncs for .obsidian/ activation, same as the non-configurable-path test above.
			await syncAndHandleResult(fitSync, createMockNotice());
			await syncAndHandleResult(fitSync, createMockNotice());

			expect(fitNoticeSpy).toHaveBeenCalled();
			expect(localVault.getAllFilesAsRaw()).toEqual({
				[FITATTRIBUTES_PATH]: fitAttributesContent, // on disk unchanged — only the in-memory parse drops the bad rule
				'.obsidian/graph.json': 'graph content', // its own valid rule still applies
			});
			expect(await fitSync.explainStatus()).toEqual(expect.objectContaining({
				fitAttributesNote: expect.stringContaining('.obsidian/bad.json'),
			}));
			fitNoticeSpy.mockRestore();
		});

		it('does not show the .fitattributes.json warning Notice once the file is fixed', async () => {
			const fitNoticeSpy = vi.spyOn(FitNotice.prototype, 'show').mockImplementation(() => {});
			const fitSync = createFitSync();
			localVault.setFile(FITATTRIBUTES_PATH, JSON.stringify({ '.obsidian/graph.json': { format: 'text' } }));

			await syncAndHandleResult(fitSync, createMockNotice());

			expect(fitNoticeSpy).not.toHaveBeenCalled();
			fitNoticeSpy.mockRestore();
		});

		it('explainStatus surfaces fitAttributesNote for a malformed .fitattributes.json, even with nothing else pending', async () => {
			const fitSync = createFitSync();
			localVault.setFile('note.md', 'content');
			localVault.setFile(FITATTRIBUTES_PATH, '{not valid json');

			// Establish a baseline sync (with the malformed file already in place) so
			// explainStatus() reaches its normal issues/ok branches, not never-synced.
			await syncAndHandleResult(fitSync, createMockNotice());

			const explanation = await fitSync.explainStatus();

			expect(explanation).toEqual(expect.objectContaining({
				kind: 'issues',
				fitAttributesNote: expect.stringContaining('.fitattributes.json is malformed'),
			}));
		});
	});

	describe('Explain Sync Status — pending clash vs. the _fit/ copy on disk', () => {
		// Both sides edit a binary file differently, so the sync writes _fit/image.png and
		// records a pending clash.
		async function syncIntoPendingClash(): Promise<FitSync> {
			const fitSync = createFitSync();
			const base = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]).buffer;
			localVault.setFile('image.png', FileContent.fromArrayBuffer(base, 'base64'));
			await remoteVault.setFile('image.png', FileContent.fromArrayBuffer(base, 'base64'));
			const remoteResult = await remoteVault.readFromSource();
			const localResult = await localVault.readFromSource();
			fitSync.fit.loadLocalStore(makeLocalStore({
				localShas: localResult.state,
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha,
			}));
			const localEdit = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]).buffer;
			const remoteEdit = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x03]).buffer;
			localVault.setFile('image.png', FileContent.fromArrayBuffer(localEdit, 'base64'));
			await remoteVault.setFile('image.png', FileContent.fromArrayBuffer(remoteEdit, 'base64'));
			await syncAndHandleResult(fitSync, createMockNotice());
			return fitSync;
		}

		it('lists the clash while its _fit/ copy exists', async () => {
			const fitSync = await syncIntoPendingClash();

			const explanation = await fitSync.explainStatus();

			expect(explanation).toEqual(expect.objectContaining({
				kind: 'issues',
				sections: [expect.objectContaining({
					heading: '1 conflicted file need resolution',
					items: [expect.objectContaining({ path: 'image.png', detail: '_fit/image.png' })],
				})],
			}));
		});

		it('stops listing the clash once the local file is edited to match its _fit/ copy', async () => {
			const fitSync = await syncIntoPendingClash();
			const fitCopy = await localVault.readFileContent('_fit/image.png');
			localVault.setFile('image.png', fitCopy);

			const explanation = await fitSync.explainStatus();

			expect(explanation).toEqual(expect.objectContaining({
				kind: 'issues',
				sections: [expect.objectContaining({
					heading: '1 local change pending next sync',
					items: [expect.objectContaining({ path: 'image.png' })],
				})],
			}));
		});

		it('keeps listing the clash while the local file differs from its _fit/ copy, even after an edit', async () => {
			const fitSync = await syncIntoPendingClash();
			const edited = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x09]).buffer;
			localVault.setFile('image.png', FileContent.fromArrayBuffer(edited, 'base64'));

			const explanation = await fitSync.explainStatus();

			expect(explanation).toEqual(expect.objectContaining({
				kind: 'issues',
				sections: [expect.objectContaining({
					heading: '1 conflicted file need resolution',
					items: [expect.objectContaining({ path: 'image.png', detail: '_fit/image.png' })],
				})],
			}));
		});

		it('keeps listing the clash when the local file is gone but the _fit/ copy remains', async () => {
			// Same state a delete/modify clash starts in, so deleting the local file is not a resolution.
			const fitSync = await syncIntoPendingClash();
			localVault.deleteFile('image.png');

			const explanation = await fitSync.explainStatus();

			expect(explanation).toEqual(expect.objectContaining({
				kind: 'issues',
				sections: [expect.objectContaining({
					heading: '1 conflicted file need resolution',
					items: [expect.objectContaining({ path: 'image.png', detail: '_fit/image.png' })],
				})],
			}));
		});

		it('shows the deletion the next sync will push when both the local file and the _fit/ copy are deleted', async () => {
			// Phase 0 treats this as a resolved clash and pushes the deletion, so Explain must
			// not report "all in sync" while that is pending.
			const fitSync = await syncIntoPendingClash();
			localVault.deleteFile('image.png');
			localVault.deleteFile('_fit/image.png');

			const explanation = await fitSync.explainStatus();

			expect(explanation).toEqual(expect.objectContaining({
				kind: 'issues',
				sections: [expect.objectContaining({
					heading: '1 local change pending next sync',
					items: [expect.objectContaining({ path: 'image.png' })],
				})],
			}));
		});

		it('stops listing the clash once the user deletes its _fit/ copy, without a sync in between', async () => {
			const fitSync = await syncIntoPendingClash();
			localVault.deleteFile('_fit/image.png');

			const explanation = await fitSync.explainStatus();

			expect(explanation).toEqual(expect.objectContaining({
				kind: 'issues',
				sections: [expect.objectContaining({
					// Resolved, so it is now just a local edit waiting for the next sync
					heading: '1 local change pending next sync',
					items: [expect.objectContaining({ path: 'image.png' })],
				})],
			}));
		});
	});

	describe('Line-based text merge', () => {
		async function setupSyncedNote(fitSync: FitSync, content: string) {
			localVault.setFile('note.md', content);
			await remoteVault.setFile('note.md', content);
			const remoteResult = await remoteVault.readFromSource();
			const localResult = await localVault.readFromSource();
			fitSync.fit.loadLocalStore(makeLocalStore({
				localShas: localResult.state,
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha,
			}));
		}

		it('merges edits to different, non-adjacent lines', async () => {
			const fitSync = createFitSync();
			const base = 'line1\nline2\nline3\nline4\nline5\n';
			await setupSyncedNote(fitSync, base);

			localVault.setFile('note.md', 'line1\nline2-local\nline3\nline4\nline5\n');
			await remoteVault.setFile('note.md', 'line1\nline2\nline3\nline4-remote\nline5\n');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			const files = localVault.getAllFilesAsRaw();
			expect(files).not.toHaveProperty('_fit/note.md');
			expect(files['note.md']).toBe('line1\nline2-local\nline3\nline4-remote\nline5\n');
		});

		it('pushes the merged note to the remote, so both sides end up identical', async () => {
			const fitSync = createFitSync();
			await setupSyncedNote(fitSync, 'line1\nline2\nline3\nline4\nline5\n');

			localVault.setFile('note.md', 'line1\nline2-local\nline3\nline4\nline5\n');
			await remoteVault.setFile('note.md', 'line1\nline2\nline3\nline4-remote\nline5\n');

			const first = await fitSync.sync(createMockNotice() as any);
			expect(first).toEqual(expect.objectContaining({ success: true, pendingPush: ['note.md'] }));
			await syncAndHandleResult(fitSync, createMockNotice());

			const merged = 'line1\nline2-local\nline3\nline4-remote\nline5\n';
			expect(localVault.getAllFilesAsRaw()).toEqual({
				'note.md': merged, // Merged locally by the first sync
			});
			expect(remoteVault.getAllFilesAsRaw()).toEqual({
				'note.md': merged, // Pushed by the second sync
			});
		});

		it('merges a mid-list insertion on one side with an edit elsewhere on the other side', async () => {
			// The scenario a pure append-only merge could not handle: the new item
			// lands in the middle of the list, not at the end of the file.
			const fitSync = createFitSync();
			const base = '- item1\n- item2\n- item3\n';
			await setupSyncedNote(fitSync, base);

			localVault.setFile('note.md', '- item1\n- item-inserted\n- item2\n- item3\n');
			await remoteVault.setFile('note.md', '- item1\n- item2\n- item3-edited\n');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			const files = localVault.getAllFilesAsRaw();
			expect(files).not.toHaveProperty('_fit/note.md');
			expect(files['note.md']).toBe('- item1\n- item-inserted\n- item2\n- item3-edited\n');
		});

		it('merged note is not added to pendingClashes', async () => {
			const fitSync = createFitSync();
			const base = 'line1\nline2\nline3\n';
			await setupSyncedNote(fitSync, base);

			localVault.setFile('note.md', 'line1-local\nline2\nline3\n');
			await remoteVault.setFile('note.md', 'line1\nline2\nline3-remote\n');

			await syncAndHandleResult(fitSync, createMockNotice());
			expect(localStoreState.pendingClashes).not.toContain('note.md');
		});

		it('falls back to _fit/ clash file when both sides edit existing content', async () => {
			const fitSync = createFitSync();
			const base = 'line1\nline2\n';
			await setupSyncedNote(fitSync, base);

			localVault.setFile('note.md', 'line1-local\nline2\n');
			await remoteVault.setFile('note.md', 'line1-remote\nline2\n');

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));

			const files = localVault.getAllFilesAsRaw();
			expect(files).toHaveProperty('_fit/note.md');
			expect(files['note.md']).toBe('line1-local\nline2\n');
			expect(localStoreState.pendingClashes).toContain('note.md');
		});

		it('does not attempt to merge binary files, falling back to _fit/ as before', async () => {
			const fitSync = createFitSync();
			const base = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]).buffer;
			localVault.setFile('image.png', FileContent.fromArrayBuffer(base, 'base64'));
			await remoteVault.setFile('image.png', FileContent.fromArrayBuffer(base, 'base64'));
			const remoteResult = await remoteVault.readFromSource();
			const localResult = await localVault.readFromSource();
			fitSync.fit.loadLocalStore(makeLocalStore({
				localShas: localResult.state,
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha,
			}));

			const localEdit = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]).buffer;
			const remoteEdit = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x03]).buffer;
			localVault.setFile('image.png', FileContent.fromArrayBuffer(localEdit, 'base64'));
			await remoteVault.setFile('image.png', FileContent.fromArrayBuffer(remoteEdit, 'base64'));

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(localVault.getAllFilesAsRaw()).toHaveProperty('_fit/image.png');
			expect(localStoreState.pendingClashes).toContain('image.png');
		});

		it('does not merge binary content that happens to decode as valid UTF-8 (null byte present)', async () => {
			// A null byte (U+0000) is itself valid UTF-8, so TextDecoder's fatal decode
			// alone would NOT reject this content — the explicit null-byte check is what
			// catches it. Regression test for the gap where relying solely on the
			// decode-throw would have let this through to be line-spliced and corrupted.
			const fitSync = createFitSync();
			const base = new Uint8Array([0x00, 0x41, 0x42, 0x43]).buffer; // NUL + 'ABC'
			localVault.setFile('data.bin', FileContent.fromArrayBuffer(base, 'base64'));
			await remoteVault.setFile('data.bin', FileContent.fromArrayBuffer(base, 'base64'));
			const remoteResult = await remoteVault.readFromSource();
			const localResult = await localVault.readFromSource();
			fitSync.fit.loadLocalStore(makeLocalStore({
				localShas: localResult.state,
				lastFetchedRemoteShas: remoteResult.state,
				lastFetchedCommitSha: remoteResult.commitSha,
			}));

			const localEdit = new Uint8Array([0x00, 0x41, 0x42, 0x44]).buffer; // NUL + 'ABD'
			const remoteEdit = new Uint8Array([0x00, 0x41, 0x45, 0x43]).buffer; // NUL + 'AEC'
			localVault.setFile('data.bin', FileContent.fromArrayBuffer(localEdit, 'base64'));
			await remoteVault.setFile('data.bin', FileContent.fromArrayBuffer(remoteEdit, 'base64'));

			const result = await syncAndHandleResult(fitSync, createMockNotice());
			expect(result).toEqual(expect.objectContaining({ success: true }));
			expect(localVault.getAllFilesAsRaw()).toHaveProperty('_fit/data.bin');
			expect(localStoreState.pendingClashes).toContain('data.bin');
		});
	});

	describe('Hidden-path scan pruning — baseline safety', () => {
		const path = '.mytool/.git/config';
		const content = 'tracked before pruning existed';

		// Baseline: `path` was tracked and synced by a *prior* sync, before its folder was
		// pruned. Then arms pruning for *this* sync only, simulating a scan that newly skips
		// the folder. Content stays on disk throughout — only discovery is skipped.
		async function setUpSyncWithPrunedBaselinePath(skippedPrefix = '.mytool/.git'): Promise<FitSync> {
			await remoteVault.setFile(path, content);
			const remoteBaseline = await remoteVault.readFromSource();
			localVault.setFile(path, content);
			localVault.setSyncHiddenFiles(true);
			const baseline = await localVault.readFromSource();
			localVault.setOrphanedScanPrefixes([skippedPrefix]);
			const fitSync = createFitSync();
			fitSync.fit.loadLocalStore(makeLocalStore({
				localShas: baseline.state,
				lastFetchedRemoteShas: remoteBaseline.state,
				lastFetchedCommitSha: remoteBaseline.commitSha,
			}));
			return fitSync;
		}

		it('does not pull a remote edit over a path this sync could not see', async () => {
			// The local copy was never scanned, so a local edit there is invisible: pulling the
			// remote edit would overwrite it without a clash.
			const fitSync = await setUpSyncWithPrunedBaselinePath();
			await remoteVault.setFile(path, 'edited on remote this sync');

			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect({ result, files: localVault.getAllFilesAsRaw() }).toEqual({
				result: expect.objectContaining({ success: true, clash: [] }),
				files: {
					// Pruned: local copy untouched. The remote edit is neither pulled over it nor
					// reported as a clash, and no _fit/ copy is written.
					'.mytool/.git/config': content,
				},
			});
		});

		it('tells the user which paths the hidden-path scan could not list, when a remote file sits under them', async () => {
			const fitSync = createFitSync();
			localVault.setUnlistablePaths(['.mytool', '/']);
			await remoteVault.setFile('note.md', 'x'); // Gives the sync something to do
			await remoteVault.setFile('.mytool/config', 'x'); // Under both unlistable paths
			const notice = createMockNotice();

			await syncAndHandleResult(fitSync, notice);

			expect(notice._calls.at(-1)).toEqual({ method: 'setMessage', args: [
				'Sync successful\n\n' +
				"2 path(s) couldn't be scanned for hidden files, possibly due to an unreadable entry " +
				'inside, so hidden files under them are not syncing:\n' +
				'• .mytool\n' +
				'• / (the whole hidden-file scan)'
			] });
		});

		it('does not tell the user about an unlistable path with nothing tracked or on the remote under it', async () => {
			const fitSync = createFitSync();
			localVault.setUnlistablePaths(['.unrelated-tool', '/']);
			await remoteVault.setFile('note.md', 'x'); // Gives the sync something to do; not a hidden path
			const notice = createMockNotice();

			await syncAndHandleResult(fitSync, notice);

			expect(notice._calls.at(-1)).toEqual({ method: 'setMessage', args: ['Sync successful'] });
		});

		it('tells the user about an unlistable path that holds a synced file, even when nothing changed remotely', async () => {
			const fitSync = createFitSync();
			localVault.setSyncHiddenFiles(true);
			localVault.setFile('.mytool/config', 'x');
			await remoteVault.setFile('.mytool/config', 'x');
			await syncAndHandleResult(fitSync, createMockNotice()); // Baselines the file
			localVault.setUnlistablePaths(['.mytool']);
			const notice = createMockNotice();

			await syncAndHandleResult(fitSync, notice);

			expect(notice._calls.at(-1)).toEqual({ method: 'setMessage', args: [
				'Sync successful\n\n' +
				"1 path(s) couldn't be scanned for hidden files, possibly due to an unreadable entry " +
				'inside, so hidden files under them are not syncing:\n' +
				'• .mytool'
			] });
		});

		it('tells the user only about the unlistable paths that something tracked or remote sits under', async () => {
			const fitSync = createFitSync();
			localVault.setUnlistablePaths(['.mytool', '.unrelated-tool']);
			await remoteVault.setFile('.mytool/config', 'x');
			const notice = createMockNotice();

			await syncAndHandleResult(fitSync, notice);

			expect(notice._calls.at(-1)).toEqual({ method: 'setMessage', args: [
				'Sync successful\n\n' +
				"1 path(s) couldn't be scanned for hidden files, possibly due to an unreadable entry " +
				'inside, so hidden files under them are not syncing:\n' +
				'• .mytool'
			] });
		});

		it('does not push a deletion for a baseline path this sync pruned', async () => {
			// Belt-and-suspenders with the independent stat safeguard in
			// pushChangedFilesToRemote (it stats every local-REMOVED path before deleting from
			// remote, which already catches this since the file is still physically present).
			// This documents that the outcome stays safe either way; the two remote-side tests
			// around it are where the orphaned-prefix filters' own contribution is observable.
			const fitSync = await setUpSyncWithPrunedBaselinePath();

			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect({ result, remote: remoteVault.getAllFilesAsRaw() }).toEqual({
				result: expect.objectContaining({ success: true }),
				remote: { [path]: content }, // Not deleted from remote
			});
		});

		it.each([
			['a skipped folder', '.mytool/.git'],
			// Hidden paths all come from the hidden-path scan, so a failed root listing skips them all.
			['the hidden-path scan root', '/'],
		])('does not apply a remote deletion to a path under %s that this sync could not see', async (_label, skippedPrefix) => {
			// Local content under a skipped path was never scanned, so a local edit there is
			// invisible — applying the remote deletion would destroy it. Without the filter the
			// same scenario instead surfaces a junk REMOVED/REMOVED clash for a file that is
			// still on disk.
			const fitSync = await setUpSyncWithPrunedBaselinePath(skippedPrefix);
			remoteVault.clear();
			await remoteVault.setFile('other.md', 'x');

			const result = await syncAndHandleResult(fitSync, createMockNotice());

			expect({ result, files: localVault.getAllFilesAsRaw() }).toEqual({
				result: expect.objectContaining({ success: true, clash: [] }),
				files: {
					'.mytool/.git/config': content, // Pruned: still on disk, untouched by the remote deletion
					'other.md': 'x',                // Ordinary remote addition, pulled
				},
			});
		});

		describe('an ordinary path under a folder the hidden-path scan could not list', () => {
			// Obsidian's index lists ordinary files whether or not the adapter can list their
			// folder, so the scan did see them. Only the folder's hidden contents are unknown.
			const notePath = 'notes/a.md';

			async function setUpSyncedNoteWithUnlistableFolder(): Promise<FitSync> {
				await remoteVault.setFile(notePath, 'v1');
				const remoteBaseline = await remoteVault.readFromSource();
				localVault.setFile(notePath, 'v1');
				localVault.setSyncHiddenFiles(true);
				const baseline = await localVault.readFromSource();
				localVault.setOrphanedScanPrefixes(['notes']);
				const fitSync = createFitSync();
				fitSync.fit.loadLocalStore(makeLocalStore({
					localShas: baseline.state,
					lastFetchedRemoteShas: remoteBaseline.state,
					lastFetchedCommitSha: remoteBaseline.commitSha,
				}));
				return fitSync;
			}

			it('still pulls a remote edit', async () => {
				const fitSync = await setUpSyncedNoteWithUnlistableFolder();
				await remoteVault.setFile(notePath, 'v2 from remote');

				const result = await syncAndHandleResult(fitSync, createMockNotice());

				expect({ result, files: localVault.getAllFilesAsRaw() }).toEqual({
					result: expect.objectContaining({ success: true }),
					files: { [notePath]: 'v2 from remote' },
				});
			});

			it('still pushes a local edit', async () => {
				const fitSync = await setUpSyncedNoteWithUnlistableFolder();
				localVault.setFile(notePath, 'v2 from local');

				const result = await syncAndHandleResult(fitSync, createMockNotice());

				expect({ result, remote: remoteVault.getAllFilesAsRaw() }).toEqual({
					result: expect.objectContaining({ success: true }),
					remote: { [notePath]: 'v2 from local' },
				});
			});
		});
	});

	// The sections above use FakeLocalVault, which simulates scan outcomes. These run FitSync over
	// the real LocalVault scan (on an in-memory Obsidian vault) for behavior that comes from what the
	// scan itself reports, such as `.gitignore` filtering (docs/sync-logic.md § Gitignore Patterns).
	describe('Real LocalVault scan — .gitignore against tracked and untracked paths', () => {
		const ORDINARY = { name: 'ordinary', path: 'scratch.log', ignoreRule: '*.log\n' };
		const HIDDEN = { name: 'hidden', path: '.cursor/hooks.json', ignoreRule: '.cursor/\n' };
		const PATH_KINDS = [ORDINARY, HIDDEN];

		let vault: FakeObsidianVault;

		beforeEach(() => {
			vault = new FakeObsidianVault();
			// The fake adapter has no list(), which the hidden-path scan needs to find `.cursor/` and
			// `.gitignore`: list direct children of a folder ('' or '/' = root).
			(vault.adapter as any).list = async (dir: string) => {
				const prefix = dir === '' || dir === '/' ? '' : dir.replace(/\/$/, '') + '/';
				const files: string[] = [];
				const folders = new Set<string>();
				for (const path of (vault as any).filesOnDisk.keys() as Iterable<string>) {
					if (!path.startsWith(prefix)) continue;
					const rest = path.slice(prefix.length);
					const slash = rest.indexOf('/');
					if (slash === -1) files.push(path);
					else folders.add(prefix + rest.slice(0, slash));
				}
				return { files, folders: [...folders] };
			};
			localStoreState = makeLocalStore({ lastFetchedCommitSha: null });
		});

		function createRealScanFit(): Fit {
			const fit = new Fit({ ...DEFAULT_SETTINGS, ...testSettings } as FitSettings, localStoreState, vault as any);
			fit.remoteVault = remoteVault as any;
			return fit;
		}

		async function syncRealScan(notice = createMockNotice()) {
			const fit = createRealScanFit();
			const fitSync = new FitSync(fit, async (updates: Partial<LocalStores>) => {
				Object.assign(localStoreState, updates);
				fit.loadLocalStore(localStoreState);
			});
			return syncAndHandleResult(fitSync, notice);
		}

		const isHidden = (path: string) => path.split('/').some(part => part.startsWith('.'));

		async function readLocal(path: string): Promise<string | undefined> {
			try {
				return await vault.adapter.read(path);
			} catch {
				return undefined;
			}
		}

		async function writeLocal(path: string, content: string) {
			if (isHidden(path) || await readLocal(path) !== undefined) {
				await vault.adapter.write(path, content);
			} else {
				await vault.create(path, content);
			}
		}

		async function deleteLocal(path: string) {
			if (isHidden(path)) {
				await vault.adapter.remove(path);
			} else {
				await vault.delete(StubTFile.ofPath(path) as any);
			}
		}

		/** A path both sides have synced, which a .gitignore rule now matches (not yet synced). */
		async function trackedThenIgnored(kind: typeof ORDINARY) {
			await remoteVault.setFile(kind.path, 'v1');
			await syncRealScan();
			expect(await readLocal(kind.path)).toBe('v1');
			await writeLocal('.gitignore', kind.ignoreRule);
		}

		describe.each(PATH_KINDS)('$name path', (kind) => {
			it('given a path never synced and matched by .gitignore, should never push it', async () => {
				await writeLocal('.gitignore', kind.ignoreRule);
				await writeLocal(kind.path, 'local only');

				await syncRealScan();

				expect(remoteVault.getAllFilesAsRaw()).toEqual({ '.gitignore': kind.ignoreRule });
			});

			it('given a remote file at the path of a local file that .gitignore matches, should keep the local file and save the remote copy to _fit/', async () => {
				await writeLocal('.gitignore', kind.ignoreRule);
				await writeLocal(kind.path, 'local only');
				await remoteVault.setFile(kind.path, 'remote added');

				await syncRealScan();

				expect(await readLocal(kind.path)).toBe('local only');
				expect(await readLocal(`_fit/${kind.path}`)).toBe('remote added');
			});

			it('given a tracked path later matched by .gitignore and deleted locally, should push the deletion', async () => {
				await trackedThenIgnored(kind);
				await deleteLocal(kind.path);

				await syncRealScan();

				expect(remoteVault.getAllFilesAsRaw()).toEqual({ '.gitignore': kind.ignoreRule });
			});

			it('given a tracked path later matched by .gitignore and unchanged, should leave it on both sides', async () => {
				await trackedThenIgnored(kind);

				await syncRealScan();

				expect(await readLocal(kind.path)).toBe('v1');
				expect(remoteVault.getAllFilesAsRaw()).toEqual({ [kind.path]: 'v1', '.gitignore': kind.ignoreRule });
			});

			it('given a tracked path later matched by .gitignore and edited locally, should push the edit like any tracked path', async () => {
				await trackedThenIgnored(kind);
				await writeLocal(kind.path, 'v2 local');

				await syncRealScan();

				expect(remoteVault.getAllFilesAsRaw()).toEqual({ [kind.path]: 'v2 local', '.gitignore': kind.ignoreRule });
			});

			it('given a tracked path later matched by .gitignore and edited remotely, should pull the edit like any tracked path', async () => {
				await trackedThenIgnored(kind);
				await remoteVault.setFile(kind.path, 'v2 remote');

				await syncRealScan();

				expect(await readLocal(kind.path)).toBe('v2 remote');
				expect(await readLocal(`_fit/${kind.path}`)).toBeUndefined();
			});

			it('given a tracked path later matched by .gitignore and edited on both sides, should keep the local edit and save the remote copy to _fit/', async () => {
				await trackedThenIgnored(kind);
				await writeLocal(kind.path, 'v2 local');
				await remoteVault.setFile(kind.path, 'v2 remote');

				await syncRealScan();

				expect(await readLocal(kind.path)).toBe('v2 local');
				expect(await readLocal(`_fit/${kind.path}`)).toBe('v2 remote');
			});

			it.each([
				['unedited', undefined],
				['edited', 'v2 local'],
			])('given a tracked path later matched by .gitignore, %s locally and deleted remotely, should keep the local file, untracked', async (_label, localEdit) => {
				await trackedThenIgnored(kind);
				if (localEdit) await writeLocal(kind.path, localEdit);
				await remoteVault.applyChanges([], [kind.path]);

				await syncRealScan();

				expect(await readLocal(kind.path)).toBe(localEdit ?? 'v1');
				expect(remoteVault.getAllFilesAsRaw()).toEqual({ '.gitignore': kind.ignoreRule });
			});

			it('given a tracked path later matched by .gitignore and deleted remotely, should then treat the kept file as untracked', async () => {
				await trackedThenIgnored(kind);
				await remoteVault.applyChanges([], [kind.path]);
				await syncRealScan();
				await writeLocal(kind.path, 'v2 local');
				const notice = createMockNotice();

				await syncRealScan(notice);

				expect(remoteVault.getAllFilesAsRaw()).toEqual({ '.gitignore': kind.ignoreRule });
				expect(notice._calls.at(-1)?.args[0]).not.toContain('still syncing');
			});

			it('given a tracked path later matched by .gitignore and deleted remotely, should tell the user the local file was left in place', async () => {
				await trackedThenIgnored(kind);
				await remoteVault.applyChanges([], [kind.path]);

				const result = await syncRealScan();

				expect(result).toEqual(expect.objectContaining({
					changeGroups: expect.arrayContaining([
						{
							heading: expect.stringContaining('Local file updates'),
							changes: [{ path: kind.path, type: 'MODIFIED', note: 'no longer tracked remotely, left in place' }]
						}
					])
				}));
			});
		});

		it.each(PATH_KINDS)('given a tracked $name path a new .gitignore rule matches, should report no change for it and list it as still syncing', async (kind) => {
			// The Explain view lists what getLocalChanges() returns.
			await trackedThenIgnored(kind);

			const { changes, ignoredTrackedPaths } = await createRealScanFit().getLocalChanges();

			expect({ changes, ignoredTrackedPaths }).toEqual({
				changes: [{ path: '.gitignore', type: 'ADDED' }],
				ignoredTrackedPaths: [kind.path],
			});
		});

		it.each(PATH_KINDS)('given a tracked $name path a .gitignore rule matches, should tell the user in the sync notice that it is still syncing', async (kind) => {
			await trackedThenIgnored(kind);
			const notice = createMockNotice();

			await syncRealScan(notice);

			expect(notice._calls.at(-1)?.args[0]).toContain(`match .gitignore but are still syncing`);
			expect(notice._calls.at(-1)?.args[0]).toContain(`• ${kind.path}`);
		});

		it('given a clash the user merged by hand and whose _fit/ copy they deleted, should push the merge and list no _fit/ path', async () => {
			await remoteVault.setFile('Day/d.md', 'base');
			await syncRealScan();
			await writeLocal('Day/d.md', 'local edit');
			await remoteVault.setFile('Day/d.md', 'remote edit');
			await syncRealScan();
			expect(await readLocal('_fit/Day/d.md')).toBe('remote edit');
			await writeLocal('Day/d.md', 'merged');
			await deleteLocal('_fit/Day/d.md');

			const result = await syncRealScan();

			expect(result).toEqual(expect.objectContaining({
				success: true,
				clash: [],
				changeGroups: [
					{ heading: 'Local file updates:', changes: [] }, // Nothing written locally, so no _fit/ path is listed
					// The label is ADDED although the remote already had the path (cosmetic, TODO(#406))
					{ heading: 'Remote file updates:', changes: [{ path: 'Day/d.md', type: 'ADDED' }] },
				],
			}));
		});

		describe.each(PATH_KINDS)('$name path, ignore rule lifecycle', (kind) => {
			it('given a remote-only file at a path .gitignore matches, should pull it like any remote add', async () => {
				await writeLocal('.gitignore', kind.ignoreRule);
				await remoteVault.setFile(kind.path, 'from other device');

				await syncRealScan();

				expect(vault.getAllFilesAsRaw()).toEqual({
					'.gitignore': kind.ignoreRule, // Untouched: the local rule that matches the remote path
					[kind.path]: 'from other device', // Pulled despite the rule, which only gates local adds
				});
			});

			it('given an untracked ignored file whose rule is then removed, should push it', async () => {
				await writeLocal('.gitignore', kind.ignoreRule);
				await writeLocal(kind.path, 'local only');
				await syncRealScan();
				await writeLocal('.gitignore', '');

				await syncRealScan();

				expect(remoteVault.getAllFilesAsRaw()).toEqual({
					'.gitignore': '', // Pushed with the rule removed
					[kind.path]: 'local only', // No longer ignored, so pushed like a new file
				});
			});

			it('given a kept-untracked file whose remote copy was deleted and whose rule is then removed, should push it again', async () => {
				await trackedThenIgnored(kind);
				await remoteVault.applyChanges([], [kind.path]);
				await syncRealScan();
				await writeLocal('.gitignore', '');

				await syncRealScan();

				expect(remoteVault.getAllFilesAsRaw()).toEqual({
					'.gitignore': '', // Pushed with the rule removed
					[kind.path]: 'v1', // Kept locally after the remote delete, pushed again once not ignored
				});
			});
		});
	});
});
