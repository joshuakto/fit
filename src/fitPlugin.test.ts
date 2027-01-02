// Unit tests for FitPlugin: persistence lifecycle, sync-outcome UI coordination, and
// settings-driven notice behavior. Mocks only true external boundaries (Obsidian's
// Notice/Modal/Plugin API via src/__mocks__/obsidian.ts); internal collaborators like
// src/utils.ts's showFileChanges run for real so their own logic stays covered here.
// See src/fitStatusExplainer.test.ts for the status-explanation formatting itself.
import { describe, it, expect, vi, type Mock, beforeEach, afterEach } from 'vitest';
import FitPlugin from '@/fitPlugin';
import { FitStatusModal } from '@/fitStatusModal';
import { DEFAULT_SETTINGS } from '@/fitSettings';
import { FITATTRIBUTES_PATH } from '@/fitAttributes';
import type { LocalStores } from '@/localStores';
import type { BlobSha } from '@/util/hashing';
import { FakeSecretStorage } from './testUtils';
import { VaultError } from '@/vault';
import { fitLogger } from '@/logger';

vi.mock('@/fitStatusModal', () => ({
	// Must use a regular function (not arrow) so it can be used as a constructor with `new`.
	FitStatusModal: vi.fn().mockImplementation(function(
		this: { open: ReturnType<typeof vi.fn>; renderable: unknown },
		_app: unknown, renderable: unknown
	) {
		this.open = vi.fn();
		this.renderable = renderable;
	})
}));

const { NoticeCtor } = vi.hoisted(() => ({ NoticeCtor: vi.fn() }));

// Spy on the real (mocked-Obsidian) Notice constructor rather than mocking showFileChanges
// itself, so showFileChanges's own DOM-building logic stays exercised by these tests.
vi.mock('obsidian', async (importOriginal) => {
	const actual = await importOriginal<typeof import('obsidian')>();
	class SpyNotice extends actual.Notice {
		constructor(message: string, duration?: number) {
			super(message, duration);
			NoticeCtor(message, duration);
		}
	}
	return { ...actual, Notice: SpyNotice };
});

// Minimal stand-in for FitSync: holds the plugin's saveLocalStoreCallback (passed in its
// constructor exactly as real code does) and exposes a helper to simulate a sync save,
// letting tests drive lifecycle operations through the same path as real FitSync calls.
class StubFitSync {
	isActive = false;
	private callback: (store: Partial<LocalStores>) => Promise<void>;

	constructor(callback: (store: Partial<LocalStores>) => Promise<void>) {
		this.callback = callback;
	}

	async simulateSyncSave(data: Partial<LocalStores>) {
		await this.callback(data);
	}

	getSyncErrorMessage = vi.fn().mockReturnValue('error');
	sync = vi.fn();
	explainStatus = vi.fn();
}

function makePlugin() {
	const plugin = new FitPlugin({} as any, {} as any);
	(plugin.app as any).secretStorage = new FakeSecretStorage();
	plugin.settings = { ...DEFAULT_SETTINGS };
	plugin.fit = { loadLocalStore: vi.fn(), loadSettings: vi.fn() } as any;
	plugin.fitSync = new StubFitSync(plugin.saveLocalStoreCallback) as any;
	return plugin;
}

function mockLoad(plugin: FitPlugin, data: Record<string, any>) {
	(plugin.loadData as Mock).mockResolvedValue(data);
}

function mockLoadImpl(plugin: FitPlugin, impl: () => Promise<Record<string, any>>) {
	(plugin.loadData as Mock).mockImplementation(impl);
}

function mockSaveImpl(plugin: FitPlugin, impl: (data: any) => Promise<void>) {
	(plugin.saveData as Mock).mockImplementation(impl);
}

const sha = (s: string) => s as BlobSha;

describe('FitPlugin persistence lifecycle', () => {
	describe('after FitSync saves to store', () => {
		it('pendingClashes survive a simulated plugin reload', async () => {
			const plugin = makePlugin();
			let persisted: Record<string, any> = {};
			mockLoadImpl(plugin, () => Promise.resolve({ ...persisted }));
			mockSaveImpl(plugin, (data) => { persisted = data; return Promise.resolve(); });

			await (plugin.fitSync as unknown as StubFitSync).simulateSyncSave({
				localShas: { 'a.md': sha('sha1') },
				pendingClashes: ['x.md'],
			});

			const reloaded = makePlugin();
			mockLoad(reloaded, { ...persisted });
			await reloaded.loadLocalStore();

			expect(reloaded.localStore).toMatchObject({
				localShas: { 'a.md': 'sha1' },
				pendingClashes: ['x.md'],
			});
		});

		it('notifies Fit of the updated store', async () => {
			const plugin = makePlugin();
			mockLoad(plugin, {});

			await (plugin.fitSync as unknown as StubFitSync).simulateSyncSave({
				localShas: { 'f.md': sha('shaF') },
			});

			expect(plugin.fit.loadLocalStore).toHaveBeenCalledWith(
				expect.objectContaining({ localShas: { 'f.md': 'shaF' } })
			);
		});

		it('merges partial update into existing in-memory store', async () => {
			const plugin = makePlugin();
			plugin.localStore = { localShas: { 'existing.md': sha('old') }, pendingClashes: [], lastFetchedCommitSha: null, lastFetchedRemoteShas: {}, lastFetchedRemoteSha: undefined, unpushedFiles: {} };

			await (plugin.fitSync as unknown as StubFitSync).simulateSyncSave({ pendingClashes: ['z.md'] });

			expect(plugin.saveData).toHaveBeenCalledWith(
				expect.objectContaining({
					localShas: { 'existing.md': 'old' },
					pendingClashes: ['z.md'],
				})
			);
		});
	});

	describe('saveLocalStore / saveSettings write merged in-memory state', () => {
		it('saveLocalStore includes settings fields so concurrent saveSettings cannot lose them', async () => {
			const plugin = makePlugin();
			plugin.settings = { pat: 'token', owner: 'alice', repo: 'r', branch: 'main' } as any;
			plugin.localStore = { localShas: { 'a.md': sha('s1') }, pendingClashes: [], lastFetchedCommitSha: null, lastFetchedRemoteShas: {}, lastFetchedRemoteSha: undefined, unpushedFiles: {} };

			await plugin.saveLocalStore();

			expect(plugin.saveData).toHaveBeenCalledWith(
				expect.objectContaining({ pat: 'token', localShas: { 'a.md': 's1' } })
			);
		});

		it('saveSettings includes localStore fields so concurrent saveLocalStore cannot lose them', async () => {
			const plugin = makePlugin();
			plugin.fit = { loadLocalStore: vi.fn(), loadSettings: vi.fn() } as any;
			plugin.settings = { ...DEFAULT_SETTINGS, pat: 'token', owner: 'alice', repo: 'r', branch: 'main', checkEveryXMinutes: 5 };
			plugin.localStore = { localShas: {}, pendingClashes: ['x.md'], lastFetchedCommitSha: null, lastFetchedRemoteShas: {}, lastFetchedRemoteSha: undefined, unpushedFiles: {} };
			plugin.startOrUpdateAutoSyncInterval = vi.fn() as any;

			await plugin.saveSettings();

			expect(plugin.saveData).toHaveBeenCalledWith(
				expect.objectContaining({ pat: 'token', pendingClashes: ['x.md'] })
			);
		});

		it('concurrent saveLocalStore + saveSettings both land in the final persisted state', async () => {
			const plugin = makePlugin();
			plugin.fit = { loadLocalStore: vi.fn(), loadSettings: vi.fn() } as any;
			plugin.settings = { ...DEFAULT_SETTINGS, pat: 'token' };
			plugin.localStore = { localShas: {}, pendingClashes: ['x.md'], lastFetchedCommitSha: null, lastFetchedRemoteShas: {}, lastFetchedRemoteSha: undefined, unpushedFiles: {} };
			plugin.startOrUpdateAutoSyncInterval = vi.fn() as any;

			// Fire both without awaiting — simulates concurrent execution
			await Promise.all([plugin.saveLocalStore(), plugin.saveSettings()]);

			// Both calls write full merged state, so both contain both sides
			for (const call of (plugin.saveData as Mock).mock.calls) {
				expect(call[0]).toMatchObject({ pat: 'token', pendingClashes: ['x.md'] });
			}
		});
	});

	describe('loadLocalStore from disk', () => {
		it('defaults all fields when stored data is empty', async () => {
			const plugin = makePlugin();
			mockLoad(plugin, {});
			await plugin.loadLocalStore();
			expect(plugin.localStore).toMatchObject({
				localShas: {},
				lastFetchedRemoteShas: {},
				lastFetchedCommitSha: null,
				unpushedFiles: {},
				pendingClashes: [],
			});
		});

		it('migrates legacy lastFetchedRemoteSha field', async () => {
			const plugin = makePlugin();
			mockLoad(plugin, { lastFetchedRemoteSha: { 'file.md': sha('oldsha') } });
			await plugin.loadLocalStore();
			expect(plugin.localStore.lastFetchedRemoteShas).toEqual({ 'file.md': 'oldsha' });
		});
	});

	describe('loadSettings from disk', () => {
		it('defaults githubHost to github.com for vaults saved before enterprise host support', async () => {
			const plugin = makePlugin();
			mockLoad(plugin, { pat: 'token', owner: 'alice', repo: 'notes', branch: 'main' });
			await plugin.loadSettings();
			expect(plugin.settings.githubHost).toBe('github.com');
		});

		it('keeps a stored enterprise host', async () => {
			const plugin = makePlugin();
			mockLoad(plugin, { githubHost: 'github.example.com' });
			await plugin.loadSettings();
			expect(plugin.settings.githubHost).toBe('github.example.com');
		});

		it('defaults syncOnSave and syncOnOpen to false', async () => {
			const plugin = makePlugin();
			mockLoad(plugin, {});
			await plugin.loadSettings();
			expect(plugin.settings.syncOnSave).toBe(false);
			expect(plugin.settings.syncOnOpen).toBe(false);
		});

		it('keeps stored syncOnSave/syncOnOpen values', async () => {
			const plugin = makePlugin();
			mockLoad(plugin, { syncOnSave: true, syncOnOpen: true });
			await plugin.loadSettings();
			expect(plugin.settings.syncOnSave).toBe(true);
			expect(plugin.settings.syncOnOpen).toBe(true);
		});
	});
});

describe('FitPlugin GitHub token in secret storage', () => {
	const secrets = (plugin: FitPlugin) => (plugin.app as any).secretStorage as FakeSecretStorage;
	const lastSaved = (plugin: FitPlugin) => (plugin.saveData as Mock).mock.lastCall?.[0];

	it('given a plaintext token from an older version, should move it into secret storage and use it', async () => {
		const plugin = makePlugin();
		mockLoad(plugin, { pat: 'ghp_old', owner: 'alice' });
		await plugin.loadSettings();
		expect(secrets(plugin).getSecret(plugin.settings.patSecretName)).toBe('ghp_old');
		expect(plugin.settings.pat).toBe('ghp_old');
	});

	it('given a plaintext token from an older version, should rewrite data.json without it, keeping sync state', async () => {
		const plugin = makePlugin();
		mockLoad(plugin, { pat: 'ghp_old', owner: 'alice', localShas: { 'a.md': 's1' } });
		await plugin.loadSettings();
		const saved = lastSaved(plugin);
		expect(saved).toEqual(expect.objectContaining({
			patSecretName: plugin.settings.patSecretName, owner: 'alice', localShas: { 'a.md': 's1' },
		}));
		expect(saved).not.toHaveProperty('pat');
	});

	it('given a stored secret name, should resolve the token from secret storage without rewriting data.json', async () => {
		const plugin = makePlugin();
		secrets(plugin).setSecret('my-token', 'ghp_new');
		mockLoad(plugin, { patSecretName: 'my-token' });
		await plugin.loadSettings();
		expect(plugin.settings.pat).toBe('ghp_new');
		expect(plugin.saveData).not.toHaveBeenCalled();
	});

	it('given secret storage rejects the move, should keep the plaintext token in use and in data.json', async () => {
		const plugin = makePlugin();
		secrets(plugin).failWrites = true;
		mockLoad(plugin, { pat: 'ghp_old' });
		await plugin.loadSettings();
		await plugin.saveSettings();
		expect(plugin.settings.pat).toBe('ghp_old');
		expect(lastSaved(plugin)).toEqual(expect.objectContaining({ pat: 'ghp_old', patSecretName: '' }));
	});

	it('given a token backed by a secret, should not write it to data.json on save', async () => {
		const plugin = makePlugin();
		secrets(plugin).setSecret('my-token', 'ghp_new');
		mockLoad(plugin, { patSecretName: 'my-token' });
		await plugin.loadSettings();
		await plugin.saveSettings();
		const saved = lastSaved(plugin);
		expect(saved).toEqual(expect.objectContaining({ patSecretName: 'my-token' }));
		expect(saved).not.toHaveProperty('pat');
	});

	it('given the secret value changes after load, should read the new value when settings are next checked', async () => {
		const plugin = makePlugin();
		secrets(plugin).setSecret('my-token', 'ghp_new');
		mockLoad(plugin, { patSecretName: 'my-token', owner: 'alice', repo: 'notes', branch: 'main' });
		await plugin.loadSettings();
		// Changed outside the plugin, e.g. in Obsidian's secret settings.
		secrets(plugin).setSecret('my-token', 'ghp_rotated');
		// Every sync starts with this check, so the new value is picked up before the sync runs.
		expect(plugin.checkSettingsConfigured()).toBe(true);
		expect(plugin.settings.pat).toBe('ghp_rotated');
	});

	it('given the secret value changes after load, should rebuild the GitHub connection with the new value', async () => {
		const plugin = makePlugin();
		secrets(plugin).setSecret('my-token', 'ghp_new');
		mockLoad(plugin, { patSecretName: 'my-token', owner: 'alice', repo: 'notes', branch: 'main' });
		await plugin.loadSettings();
		await plugin.saveSettings();
		secrets(plugin).setSecret('my-token', 'ghp_rotated');
		plugin.checkSettingsConfigured();
		// The settings page authenticates through this connection.
		expect(plugin.githubConnection?.['pat']).toBe('ghp_rotated');
	});
});

describe('FitPlugin.explainSyncStatus routing', () => {
	function makeConfiguredPlugin() {
		const plugin = makePlugin();
		plugin.settings = { pat: 'token', owner: 'alice', repo: 'notes', branch: 'main', autoSync: 'off', checkEveryXMinutes: 30 } as any;
		plugin.fit = { loadLocalStore: vi.fn(), loadSettings: vi.fn() } as any;
		return plugin;
	}

	function stubExplain(plugin: FitPlugin, result: unknown) {
		(plugin.fitSync as unknown as StubFitSync).explainStatus.mockResolvedValue(result);
	}

	beforeEach(() => {
		vi.mocked(FitStatusModal).mockClear();
	});

	it('always opens FitStatusModal regardless of explanation kind', async () => {
		const plugin = makeConfiguredPlugin();
		for (const explanation of [
			{ kind: 'never-synced' },
			{ kind: 'ok', fileCount: 5, shortSha: 'abc1234' },
			{ kind: 'issues', sections: [{ heading: 'h', description: 'd', items: [{ path: 'x.md', cls: 'file-MODIFIED' }] }], scanNote: null },
		]) {
			vi.mocked(FitStatusModal).mockClear();
			stubExplain(plugin, explanation);
			await (plugin as any).explainSyncStatus();
			expect(FitStatusModal).toHaveBeenCalledOnce();
		}
	});
});

describe('FitPlugin sync-success notice duration wiring', () => {
	// fileChangesNoticeDurationSec is stored in seconds (Setting UI is a 0-60s slider);
	// Notice's constructor wants milliseconds. This covers the unit conversion at the
	// showFileChanges call site (src/fitPlugin.ts), not showFileChanges's own pass-through.
	// settingsOverride left {} = no override, so DEFAULT_SETTINGS' own value (0) flows
	// through untouched, same as a real fresh install.
	function makeConfiguredPlugin(settingsOverride: Partial<typeof DEFAULT_SETTINGS> = {}) {
		const plugin = makePlugin();
		plugin.settings = {
			...DEFAULT_SETTINGS,
			pat: 'token', owner: 'alice', repo: 'notes', branch: 'main',
			notifyChanges: true,
			notifyConflicts: false,
			...settingsOverride,
		};
		plugin.fit = { loadLocalStore: vi.fn(), loadSettings: vi.fn() } as any;
		plugin.fitSyncRibbonIconEl = { addClass: vi.fn(), removeClass: vi.fn() } as any;
		return plugin;
	}

	const successOutcome = {
		success: true,
		changeGroups: [{ heading: 'Local file updates:', changes: [{ path: 'notes/a.md', type: 'ADDED' }] }],
		clash: []
	};

	beforeEach(() => {
		NoticeCtor.mockClear();
	});

	// onSyncStart also creates a Notice ("Initiating sync"/"Auto syncing") independent of
	// this setting, so we isolate the file-changes notice by its distinct (empty) message.
	it('converts fileChangesNoticeDurationSec (seconds) to milliseconds for the Notice', async () => {
		const plugin = makeConfiguredPlugin({ fileChangesNoticeDurationSec: 30 });
		(plugin.fitSync as unknown as StubFitSync).sync.mockResolvedValue(successOutcome);

		await (plugin as any).executeSyncWithUICoordination('manual');
		await vi.waitFor(() => expect(NoticeCtor).toHaveBeenCalledWith('', 30000));
	});

	it('creates the notice with duration 0 when no custom duration is configured', async () => {
		const plugin = makeConfiguredPlugin(); // no override - real DEFAULT_SETTINGS value is used
		(plugin.fitSync as unknown as StubFitSync).sync.mockResolvedValue(successOutcome);

		await (plugin as any).executeSyncWithUICoordination('manual');
		await vi.waitFor(() => expect(NoticeCtor).toHaveBeenCalledWith('', 0));
	});

	it('does not create a file-changes notice when notifyChanges is disabled', async () => {
		const plugin = makeConfiguredPlugin({ fileChangesNoticeDurationSec: 30 });
		plugin.settings.notifyChanges = false;
		(plugin.fitSync as unknown as StubFitSync).sync.mockResolvedValue(successOutcome);

		await (plugin as any).executeSyncWithUICoordination('manual');
		// Flush the fire-and-forget async block in executeSyncWithUICoordination
		// so a false positive (call happening after assertion) can't hide here.
		await new Promise(resolve => setTimeout(resolve, 0));

		expect(NoticeCtor).not.toHaveBeenCalledWith('', expect.anything());
	});
});

describe('FitPlugin sync-error notice content (#214)', () => {
	// A plain authentication failure (bad/revoked/expired token — indistinguishable from
	// the response) is the one case worth making actionable: a settings link.
	// rate_limited/sso_required aren't fixed by touching the token, so getSyncErrorMessage's
	// own message text is trusted as-is there — no separate check needed here.
	function makeConfiguredPlugin() {
		const plugin = makePlugin();
		plugin.settings = {
			...DEFAULT_SETTINGS,
			pat: 'token', owner: 'alice', repo: 'notes', branch: 'main',
		};
		plugin.fit = { loadLocalStore: vi.fn(), loadSettings: vi.fn() } as any;
		plugin.fitSyncRibbonIconEl = { addClass: vi.fn(), removeClass: vi.fn() } as any;
		return plugin;
	}

	// This test deliberately drives a real sync failure, which hits fitPlugin.ts's own
	// console.error (real production logging, not a test bug) — suppress it so vitest's
	// stderr capture doesn't read as an unexpected failure.
	let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	});
	afterEach(() => {
		consoleErrorSpy.mockRestore();
	});

	it('adds a settings link (wired to openPluginSettings) for a plain authentication failure', async () => {
		const plugin = makeConfiguredPlugin();
		const openSettingsSpy = vi.spyOn(plugin, 'openPluginSettings').mockImplementation(() => {});
		const stub = plugin.fitSync as unknown as StubFitSync;
		stub.sync.mockResolvedValue({ success: false, error: { type: 'authentication', details: {} } });
		stub.getSyncErrorMessage.mockReturnValue('Bad credentials. Check your GitHub personal access token.');

		await (plugin as any).executeSyncWithUICoordination('manual');

		const errorNotice = (plugin as any).currentSyncNotice.notice;
		const [message] = errorNotice.setMessage.mock.calls.at(-1);
		const links = Array.from((message as DocumentFragment).querySelectorAll('a'));

		links.find(a => a.textContent === 'Open plugin settings')!.dispatchEvent(new MouseEvent('click'));
		expect(openSettingsSpy).toHaveBeenCalled();
	});
});

// Covers FitPlugin.loadSettings' one-time migration from the retired 1.6.0-alpha.1
// obsidianSyncRules toggle to .fitattributes.json (format:"text") — see
// docs/sync-logic.md § Migrating from obsidianSyncRules. Not covered elsewhere: this is
// plugin-lifecycle wiring (raw loadData() + vault.adapter read/write + Notice), not
// fitAttributes.ts's own parse/validate logic (see fitAttributes.test.ts for that).
describe('FitPlugin.loadSettings — obsidianSyncRules migration', () => {
	function makePluginWithAdapter(reads: Record<string, string> = {}) {
		const plugin = makePlugin();
		const writes: Record<string, string> = {};
		plugin.app.vault = {
			adapter: {
				read: vi.fn(async (path: string) => {
					if (path in reads) return reads[path];
					throw new Error(`ENOENT: ${path}`);
				}),
				write: vi.fn(async (path: string, content: string) => { writes[path] = content; }),
			}
		} as any;
		return { plugin, writes };
	}

	it('writes a format:"text" entry for each legacy obsidianSyncRules path and shows a Notice', async () => {
		const { plugin, writes } = makePluginWithAdapter();
		mockLoad(plugin, {
			pat: 'token', owner: 'alice', repo: 'notes',
			obsidianSyncRules: {
				'.obsidian/appearance.json': { sync: 'replace' },
				'.obsidian/hotkeys.json': { sync: 'replace' },
			}
		});
		NoticeCtor.mockClear();

		await plugin.loadSettings();

		expect(JSON.parse(writes[FITATTRIBUTES_PATH])).toEqual({
			'.obsidian/appearance.json': { format: 'text' },
			'.obsidian/hotkeys.json': { format: 'text' },
		});
		expect(NoticeCtor).toHaveBeenCalledWith(expect.stringContaining('.fitattributes.json'), 0);
	});

	it('does not overwrite an existing .fitattributes.json entry for the same path', async () => {
		const existing = JSON.stringify({ '.obsidian/appearance.json': { format: 'json' } });
		const { plugin, writes } = makePluginWithAdapter({ [FITATTRIBUTES_PATH]: existing });
		mockLoad(plugin, {
			pat: 'token', owner: 'alice', repo: 'notes',
			obsidianSyncRules: { '.obsidian/appearance.json': { sync: 'replace' } }
		});

		await plugin.loadSettings();

		// Deliberate choice already present — migration must not clobber it, and since
		// there's nothing left to migrate, no write happens at all.
		expect(writes[FITATTRIBUTES_PATH]).toBeUndefined();
	});

	it('merges into an existing .fitattributes.json rather than overwriting unrelated entries', async () => {
		const existing = JSON.stringify({ '.obsidian/snippets/custom.css': { format: 'text' } });
		const { plugin, writes } = makePluginWithAdapter({ [FITATTRIBUTES_PATH]: existing });
		mockLoad(plugin, {
			pat: 'token', owner: 'alice', repo: 'notes',
			obsidianSyncRules: { '.obsidian/appearance.json': { sync: 'replace' } }
		});

		await plugin.loadSettings();

		expect(JSON.parse(writes[FITATTRIBUTES_PATH])).toEqual({
			'.obsidian/snippets/custom.css': { format: 'text' },
			'.obsidian/appearance.json': { format: 'text' },
		});
	});

	// The legacy setting is dropped from data.json by the next save, so a skipped migration
	// cannot be retried: the user has to be told which paths to add by hand.
	it.each([
		['has an invalid rule', JSON.stringify({ '.obsidian/hotkeys.json': { format: 'yaml' } })],
		['is not valid JSON', '{not valid json'],
	])('skips migration and tells the user which paths to add by hand when the file %s', async (_label, existing) => {
		const { plugin, writes } = makePluginWithAdapter({ [FITATTRIBUTES_PATH]: existing });
		mockLoad(plugin, {
			pat: 'token', owner: 'alice', repo: 'notes',
			obsidianSyncRules: {
				'.obsidian/appearance.json': { sync: 'replace' },
				'.obsidian/hotkeys.json': { sync: 'replace' },
			}
		});
		NoticeCtor.mockClear();

		await plugin.loadSettings();

		expect({ writes, notices: NoticeCtor.mock.calls }).toEqual({
			writes: {}, // The existing file is left untouched
			notices: [[
				'FIT: could not move your old .obsidian/ sync settings to .fitattributes.json because the existing file is not fully valid. ' +
				'Fix it, then add { "format": "text" } entries for: .obsidian/appearance.json, .obsidian/hotkeys.json',
				0,
			]],
		});
	});

	// A path the user already configured with a valid rule needs nothing added, and its
	// deliberate choice (here format:"json") must not be suggested for replacement.
	it('names only the legacy paths with no valid rule in the file', async () => {
		const existing = JSON.stringify({
			'.obsidian/appearance.json': { format: 'json' },
			'.obsidian/graph.json': { format: 'yaml' },
		});
		const { plugin, writes } = makePluginWithAdapter({ [FITATTRIBUTES_PATH]: existing });
		mockLoad(plugin, {
			pat: 'token', owner: 'alice', repo: 'notes',
			obsidianSyncRules: {
				'.obsidian/appearance.json': { sync: 'replace' },
				'.obsidian/hotkeys.json': { sync: 'replace' },
			}
		});
		NoticeCtor.mockClear();

		await plugin.loadSettings();

		expect({ writes, notices: NoticeCtor.mock.calls }).toEqual({
			writes: {},
			notices: [[
				'FIT: could not move your old .obsidian/ sync settings to .fitattributes.json because the existing file is not fully valid. ' +
				'Fix it, then add { "format": "text" } entries for: .obsidian/hotkeys.json',
				0,
			]],
		});
	});

	it('shows no Notice when the file has an invalid rule but every legacy path already has a valid one', async () => {
		const existing = JSON.stringify({
			'.obsidian/appearance.json': { format: 'json' },
			'.obsidian/graph.json': { format: 'yaml' },
		});
		const { plugin, writes } = makePluginWithAdapter({ [FITATTRIBUTES_PATH]: existing });
		mockLoad(plugin, {
			pat: 'token', owner: 'alice', repo: 'notes',
			obsidianSyncRules: { '.obsidian/appearance.json': { sync: 'replace' } }
		});
		NoticeCtor.mockClear();

		await plugin.loadSettings();

		expect({ writes, notices: NoticeCtor.mock.calls }).toEqual({ writes: {}, notices: [] });
	});

	it('migrates into an existing but empty .fitattributes.json', async () => {
		const { plugin, writes } = makePluginWithAdapter({ [FITATTRIBUTES_PATH]: '  \n' });
		mockLoad(plugin, {
			pat: 'token', owner: 'alice', repo: 'notes',
			obsidianSyncRules: { '.obsidian/appearance.json': { sync: 'replace' } }
		});

		await plugin.loadSettings();

		expect(JSON.parse(writes[FITATTRIBUTES_PATH])).toEqual({
			'.obsidian/appearance.json': { format: 'text' },
		});
	});

	it('is a no-op when there is no legacy obsidianSyncRules setting', async () => {
		const { plugin, writes } = makePluginWithAdapter();
		mockLoad(plugin, { pat: 'token', owner: 'alice', repo: 'notes' });
		NoticeCtor.mockClear();

		await plugin.loadSettings();

		expect(writes[FITATTRIBUTES_PATH]).toBeUndefined();
		expect(NoticeCtor).not.toHaveBeenCalled();
	});
});

describe('FitPlugin sync-on-save trigger', () => {
	// Vault 'modify' events are debounced: back-to-back saves coalesce into one
	// full auto sync. FIT's own pull writes also fire 'modify' (LocalVault uses
	// vault.modify/create), so the isActive guard must prevent re-triggering.
	const SAVE_DEBOUNCE_MS = 30000; // must match SAVE_SYNC_DEBOUNCE_MS in fitPlugin.ts

	function makeSaveTriggerPlugin(settingsOverride: Partial<typeof DEFAULT_SETTINGS> = {}) {
		const plugin = makePlugin();
		plugin.settings = {
			...DEFAULT_SETTINGS,
			pat: 'token', owner: 'alice', repo: 'notes', branch: 'main',
			notifyChanges: false,
			notifyConflicts: false,
			...settingsOverride,
		};
		plugin.fit = { loadLocalStore: vi.fn(), loadSettings: vi.fn() } as any;
		plugin.fitSyncRibbonIconEl = { addClass: vi.fn(), removeClass: vi.fn() } as any;
		(plugin.fitSync as unknown as StubFitSync).sync.mockResolvedValue({
			success: true, changeGroups: [], clash: [],
		});
		return plugin;
	}

	const fakeFile = { path: 'notes/a.md' };

	beforeEach(() => {
		// Scoped: unscoped useFakeTimers() hangs under Node 18 (vitest 4.1 + Node 18's
		// microtask/timer interaction) — deterministic, reproduced outside CI via Docker.
		vi.useFakeTimers({
			toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('triggers a full auto sync after the debounce window', async () => {
		const plugin = makeSaveTriggerPlugin({ syncOnSave: true });
		const stub = plugin.fitSync as unknown as StubFitSync;

		(plugin as any).onVaultFileSaved(fakeFile);
		await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS - 1);
		expect(stub.sync).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(stub.sync).toHaveBeenCalledTimes(1);
		expect(stub.sync).toHaveBeenCalledWith(expect.anything(), { isAutoSync: true });
	});

	it('is a no-op when syncOnSave is disabled', async () => {
		const plugin = makeSaveTriggerPlugin({ syncOnSave: false });
		const stub = plugin.fitSync as unknown as StubFitSync;

		(plugin as any).onVaultFileSaved(fakeFile);
		await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);

		expect(stub.sync).not.toHaveBeenCalled();
	});

	it('is a no-op while a sync is already in progress', async () => {
		const plugin = makeSaveTriggerPlugin({ syncOnSave: true });
		const stub = plugin.fitSync as unknown as StubFitSync;
		stub.isActive = true;

		(plugin as any).onVaultFileSaved(fakeFile);
		await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);

		expect(stub.sync).not.toHaveBeenCalled();
	});

	it('is a no-op when syncOnSave is disabled during the debounce window', async () => {
		const plugin = makeSaveTriggerPlugin({ syncOnSave: true });
		const stub = plugin.fitSync as unknown as StubFitSync;

		(plugin as any).onVaultFileSaved(fakeFile);
		plugin.settings.syncOnSave = false;
		await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);

		expect(stub.sync).not.toHaveBeenCalled();
	});

	it('is a no-op when a sync starts during the debounce window', async () => {
		const plugin = makeSaveTriggerPlugin({ syncOnSave: true });
		const stub = plugin.fitSync as unknown as StubFitSync;

		(plugin as any).onVaultFileSaved(fakeFile);
		stub.isActive = true;
		await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);

		expect(stub.sync).not.toHaveBeenCalled();
	});

	it('coalesces rapid successive saves into a single sync', async () => {
		const plugin = makeSaveTriggerPlugin({ syncOnSave: true });
		const stub = plugin.fitSync as unknown as StubFitSync;

		(plugin as any).onVaultFileSaved(fakeFile);
		await vi.advanceTimersByTimeAsync(1000);
		(plugin as any).onVaultFileSaved(fakeFile);
		await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);

		expect(stub.sync).toHaveBeenCalledTimes(1);
	});

	it('onunload clears a pending debounce timer', async () => {
		const plugin = makeSaveTriggerPlugin({ syncOnSave: true });
		const stub = plugin.fitSync as unknown as StubFitSync;

		(plugin as any).onVaultFileSaved(fakeFile);
		plugin.onunload();
		await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);

		expect(stub.sync).not.toHaveBeenCalled();
	});

	it('registerVaultEvents subscribes the save handler to vault modify events', () => {
		const plugin = makeSaveTriggerPlugin({ syncOnSave: true });
		plugin.app.vault = { on: vi.fn().mockReturnValue({}) } as any;
		(plugin.app as any).workspace = { on: vi.fn().mockReturnValue({}) };

		(plugin as any).registerVaultEvents();

		expect(plugin.app.vault.on).toHaveBeenCalledWith('modify', expect.any(Function));
		expect((plugin.app as any).workspace.on).toHaveBeenCalledWith('layout-change', expect.any(Function));
		expect(plugin.registerDomEvent).toHaveBeenCalledWith(document, 'visibilitychange', expect.any(Function));
		expect(plugin.registerDomEvent).toHaveBeenCalledWith(window, 'online', expect.any(Function));
	});
});

describe('FitPlugin queued manual sync', () => {
	function makeQueuePlugin() {
		const plugin = makePlugin();
		plugin.settings = {
			...DEFAULT_SETTINGS,
			pat: 'token', owner: 'alice', repo: 'notes', branch: 'main',
			notifyChanges: false, notifyConflicts: false,
		};
		plugin.fit = { loadLocalStore: vi.fn(), loadSettings: vi.fn() } as any;
		plugin.fitSyncRibbonIconEl = { addClass: vi.fn(), removeClass: vi.fn() } as any;
		return { plugin, stub: plugin.fitSync as unknown as StubFitSync };
	}
	const ok = { success: true, changeGroups: [], clash: [] };

	it('queues a manual sync requested while one is running, and runs it when that one finishes', async () => {
		const { plugin, stub } = makeQueuePlugin();
		// Hold the first sync open so the second request really arrives while it runs.
		let finishFirstSync!: () => void;
		stub.sync.mockImplementationOnce(() => {
			stub.isActive = true;
			return new Promise(resolve => {
				finishFirstSync = () => { stub.isActive = false; resolve(ok); };
			});
		});
		stub.sync.mockResolvedValue(ok);

		const first = plugin.triggerManualSync();
		await vi.waitFor(() => expect(stub.sync).toHaveBeenCalledTimes(1));
		await plugin.triggerManualSync(); // queued, not dropped
		expect(stub.sync).toHaveBeenCalledTimes(1);

		finishFirstSync();
		await first;
		await vi.waitFor(() => expect(stub.sync).toHaveBeenCalledTimes(2));
	});

	it('leaves the status as syncing when a request loses the race to a running sync', async () => {
		const { plugin, stub } = makeQueuePlugin();
		stub.sync.mockImplementationOnce(async () => {
			stub.isActive = true; // another trigger claimed sync() first and is still running
			return { success: false, error: { type: 'already-syncing', message: 'busy' } };
		});

		await (plugin as any).executeSyncWithUICoordination('auto');

		expect((plugin as any).syncStatus).toBe('syncing');
	});
});

describe('FitPlugin sync-on-resume trigger', () => {
	function makeResumePlugin(settingsOverride: Partial<typeof DEFAULT_SETTINGS> = {}, lastSyncedAt?: number) {
		const plugin = makePlugin();
		plugin.settings = {
			...DEFAULT_SETTINGS,
			pat: 'token', owner: 'alice', repo: 'notes', branch: 'main',
			autoSync: 'on', syncOnResume: true, notifyChanges: false, notifyConflicts: false,
			...settingsOverride,
		};
		plugin.localStore = { ...plugin.localStore, lastSyncedAt };
		plugin.fit = { loadLocalStore: vi.fn(), loadSettings: vi.fn() } as any;
		plugin.fitSyncRibbonIconEl = { addClass: vi.fn(), removeClass: vi.fn() } as any;
		(plugin.fitSync as unknown as StubFitSync).sync.mockResolvedValue({ success: true, changeGroups: [], clash: [] });
		return { plugin, stub: plugin.fitSync as unknown as StubFitSync };
	}

	it('syncs when the app returns to the foreground after a while', async () => {
		const { plugin, stub } = makeResumePlugin({}, Date.now() - 5 * 60000);
		plugin.handleResume();
		await vi.waitFor(() => expect(stub.sync).toHaveBeenCalledWith(expect.anything(), { isAutoSync: true }));
	});

	it('skips when the last sync was moments ago', () => {
		const { plugin, stub } = makeResumePlugin({}, Date.now() - 5000);
		plugin.handleResume();
		expect(stub.sync).not.toHaveBeenCalled();
	});

	it('skips when the last attempt was moments ago, even if it failed', async () => {
		const { plugin, stub } = makeResumePlugin({}, Date.now() - 5 * 60000);
		stub.sync.mockResolvedValue({ success: false, error: { type: 'network', message: 'offline' } });

		plugin.handleResume();
		await vi.waitFor(() => expect(stub.sync).toHaveBeenCalledTimes(1));
		await vi.waitFor(() => expect((plugin as any).activeSyncRequests).toBe(0));
		plugin.handleResume(); // the next app switch, seconds later
		await new Promise(resolve => setTimeout(resolve, 50)); // a started sync reaches stub.sync by then

		// No second attempt within the minute (#456).
		expect(stub.sync).toHaveBeenCalledTimes(1);
	});

	it('skips when the plugin is not configured, leaving no sync notice behind', () => {
		const { plugin, stub } = makeResumePlugin({ pat: '' }, 0);
		(plugin.app as any).setting = { open: vi.fn(), openTabById: vi.fn() };
		plugin.handleResume();
		expect(stub.sync).not.toHaveBeenCalled();
		expect((plugin as any).currentSyncNotice).toBeNull();
	});

	it.each([
		['auto sync is off', { autoSync: 'off' as const }],
		['the trigger is disabled', { syncOnResume: false }],
	])('skips when %s', (_label, override) => {
		const { plugin, stub } = makeResumePlugin(override, 0);
		plugin.handleResume();
		expect(stub.sync).not.toHaveBeenCalled();
	});
});

describe('FitPlugin sync-on-open trigger', () => {
	// One-shot full sync at app launch when the user opted in. Mirrors
	// handleAutoSyncTimer's guard structure (independent of the autoSync
	// dropdown; unconfigured vaults get the standard settings prompt).
	function makeOpenTriggerPlugin(settingsOverride: Partial<typeof DEFAULT_SETTINGS> = {}) {
		const plugin = makePlugin();
		plugin.settings = {
			...DEFAULT_SETTINGS,
			notifyChanges: false,
			notifyConflicts: false,
			...settingsOverride,
		};
		plugin.fit = { loadLocalStore: vi.fn(), loadSettings: vi.fn() } as any;
		plugin.fitSyncRibbonIconEl = { addClass: vi.fn(), removeClass: vi.fn() } as any;
		(plugin.fitSync as unknown as StubFitSync).sync.mockResolvedValue({
			success: true, changeGroups: [], clash: [],
		});
		return plugin;
	}

	const configured = { pat: 'token', owner: 'alice', repo: 'notes', branch: 'main' };

	it('runs a full auto sync at open when enabled and configured', async () => {
		const plugin = makeOpenTriggerPlugin({ ...configured, syncOnOpen: true });
		const stub = plugin.fitSync as unknown as StubFitSync;

		await (plugin as any).handleSyncOnOpen();

		expect(stub.sync).toHaveBeenCalledTimes(1);
		expect(stub.sync).toHaveBeenCalledWith(expect.anything(), { isAutoSync: true });
	});

	it('does nothing when syncOnOpen is disabled', async () => {
		const plugin = makeOpenTriggerPlugin({ ...configured, syncOnOpen: false });
		const stub = plugin.fitSync as unknown as StubFitSync;

		await (plugin as any).handleSyncOnOpen();

		expect(stub.sync).not.toHaveBeenCalled();
	});

	it('does nothing when settings are not configured', async () => {
		const plugin = makeOpenTriggerPlugin({ syncOnOpen: true }); // no pat/owner/repo/branch
		// `setting` is not in obsidian's App typings (see openPluginSettings' cast)
		(plugin.app as any).setting = { open: vi.fn(), openTabById: vi.fn() };
		const stub = plugin.fitSync as unknown as StubFitSync;

		await (plugin as any).handleSyncOnOpen();

		expect(stub.sync).not.toHaveBeenCalled();
	});
});

describe('FitPlugin auto-sync timer errors', () => {
	// The timer tick runs from an interval callback nobody awaits, so an error that escapes it is
	// an unhandled rejection. The real logger writes into an in-memory debug.log.
	let debugLog = '';
	const readDebugLog = async () => {
		await fitLogger.flush();
		return debugLog;
	};

	beforeEach(() => {
		debugLog = '';
		const vault = {
			adapter: {
				exists: async () => debugLog !== '',
				read: async () => debugLog,
				append: async (_path: string, data: string) => { debugLog += data; },
				rename: async () => {},
				remove: async () => {},
			},
		};
		fitLogger.configure(vault as any, 'plugins/fit');
		fitLogger.setEnabled(true);
		vi.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		fitLogger.setEnabled(false);
	});

	function makeTimerPlugin(autoSync: 'remind' | 'on', getRemoteChanges: Mock = vi.fn()) {
		const plugin = makePlugin();
		plugin.settings = {
			...DEFAULT_SETTINGS,
			pat: 'token', owner: 'alice', repo: 'notes', branch: 'main',
			autoSync,
		};
		plugin.fit = { loadSettings: vi.fn(), getRemoteChanges } as any;
		return plugin;
	}

	it('given the remind-mode remote check fails with a VaultError, should write its type, message and details to the debug log instead of rejecting', async () => {
		const error = VaultError.authentication('Bad credentials', { authSubtype: 'rate_limited' });
		const plugin = makeTimerPlugin('remind', vi.fn().mockRejectedValue(error));

		await expect((plugin as any).handleAutoSyncTimer()).resolves.toBeUndefined();

		// Each entry is prefixed with a timestamp, so the body is asserted whole after it.
		expect(await readDebugLog()).toContain(
			'[Plugin] Auto-sync timer failed: {\n' +
			'  "type": "authentication",\n' +
			'  "message": "Bad credentials",\n' +
			'  "details": {\n' +
			'    "authSubtype": "rate_limited"\n' +
			'  }\n' +
			'}');
	});

	it('given the remind-mode remote check fails with a plain Error, should write its message to the debug log instead of rejecting', async () => {
		const plugin = makeTimerPlugin('remind', vi.fn().mockRejectedValue(new Error('socket hang up')));

		await expect((plugin as any).handleAutoSyncTimer()).resolves.toBeUndefined();

		expect(await readDebugLog()).toContain('[Plugin] Auto-sync timer failed: {\n  "message": "socket hang up"\n}');
	});

	it('given settings are incomplete and Obsidian settings API is unavailable, should write the error to the debug log instead of rejecting', async () => {
		const plugin = makeTimerPlugin('remind');
		plugin.settings = { ...plugin.settings, pat: '' }; // not configured: the guard opens the settings dialog
		// makePlugin's app has no `setting`, so opening the dialog throws

		await expect((plugin as any).handleAutoSyncTimer()).resolves.toBeUndefined();

		// The TypeError text differs between JS engines, so the whole entry is matched with any
		// non-empty message instead of a literal.
		expect(await readDebugLog()).toMatch(/\[Plugin\] Auto-sync timer failed: \{\n {2}"message": ".+"\n\}/);
	});
});
