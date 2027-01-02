import { ItemView, Notice, Plugin, SettingTab, TAbstractFile, setIcon } from 'obsidian';
import { FitStatusModal } from '@/fitStatusModal';
import { renderExplanation, type AutoSyncInfo } from '@/fitStatusExplainer';
import { Fit } from '@/fit';
import FitNotice from '@/fitNotice';
import FitSettingTab from '@/fitSettingTab';
import { FitSync } from '@/fitSync';
import { VaultError } from '@/vault';
import { showFileChanges, showUnappliedConflicts } from '@/utils';
import { fitLogger } from '@/logger';
import { LocalStores, parseLocalStore } from '@/localStores';
import { handleCriticalError } from '@/util/errorHandling';
import { GitHubConnection } from '@/remotes/githubConnection';
import { treeUrl } from '@/remotes/githubHost';
import * as Encryption from "@/encryption";
import { FitSettings, DEFAULT_SETTINGS } from '@/fitSettings';
import { readPat, storeLegacyPat } from '@/patSecret';
import { FitAttributesFile, FITATTRIBUTES_PATH, parseFitAttributes } from '@/fitAttributes';

/**
 * Discriminated union representing the outcome of a sync operation.
 * Separates business logic (sync result) from UI lifecycle management.
 */
type SyncOutcome =
	| { status: 'success'; result: Awaited<ReturnType<FitSync['sync']>> & { success: true } }
	| { status: 'already-syncing' }
	| { status: 'error'; error: { type: string; message: string; details?: Record<string, unknown> } }
	| { status: 'not-configured' };

// Sync on resume is skipped when the last sync attempt is more recent than this.
const RESUME_SYNC_MIN_GAP_MS = 60000;
const STATUS_BAR_REFRESH_MS = 30000;

type SyncStatus = 'idle' | 'syncing' | 'error' | 'conflicts';


/**
 * FIT Plugin - Obsidian integration layer for sync engine.
 *
 * Thin integration layer between Obsidian and the FIT sync engine.
 * Handles Obsidian-specific concerns only:
 * - Plugin lifecycle (load/unload)
 * - Settings UI and persistence
 * - Ribbon icons and commands
 * - Auto-sync scheduling
 * - Delegating to FitSync for all business logic
 *
 * Architecture:
 * - **Role**: Obsidian plugin lifecycle manager and UI coordinator
 * - **Delegates to**: FitSync (sync orchestration), Fit (data access)
 * - **Manages**: User settings, auto-sync intervals, UI notifications
 *
 * @see FitSync - The sync orchestrator (contains business logic)
 * @see Fit - Data access layer for local/remote storage
 */
const SAVE_SYNC_DEBOUNCE_MS = 30000;

export default class FitPlugin extends Plugin {
	// Assigned in onload(), which Obsidian runs before anything else uses the plugin.
	settings!: FitSettings;
	settingTab!: FitSettingTab;
	localStore!: LocalStores;
	fit!: Fit;
	fitSync!: FitSync;
	githubConnection: GitHubConnection | null = null;
	autoSyncIntervalId: number | null = null;
	fitPullRibbonIconEl!: HTMLElement;
	fitPushRibbonIconEl!: HTMLElement;
	fitSyncRibbonIconEl!: HTMLElement;
	logger = fitLogger; // Explicit reference to singleton for future refactoring
	private activeSyncRequests = 0; // Track number of active sync attempts
	private lastGithubConnectionPat: string | null = null; // Track PAT changes
	private lastGithubConnectionHost: string | null = null; // Track host changes (cached auth user is per-host)
	private activeManualSyncRequests = 0; // Track number of active manual sync attempts
	private currentSyncNotice: FitNotice | null = null; // The active sync notice (shared by concurrent requests)
	private saveSyncDebounceTimer: number | null = null; // Pending debounced sync after a file save
	private manualSyncQueued = false; // Manual sync requested while another sync was running
	private lastSyncAttemptAt = 0; // Start of the last sync, successful or not (resume throttling)
	private statusBarEl: HTMLElement | null = null;
	private syncStatus: SyncStatus = 'idle';
	private conflictCount = 0;
	private noteSyncButtons = new Map<ItemView, HTMLElement>();

	// if settings not configured, open settings to let user quickly setup
	// Note: this is not a stable feature and might be disabled at any point in the future
	openPluginSettings() {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const appWithSetting = this.app as any as {
			setting: {
				open(): void;
				openTabById(id: string): SettingTab | null;
			}
		};
		appWithSetting.setting.open();
		appWithSetting.setting.openTabById("fit");
	}

	/**
	 * Build the sync-failure notice content. Plain authentication failures (bad/revoked/expired
	 * token — GitHub's response doesn't distinguish which) get an actionable settings link;
	 * rate-limit and SSO subtypes aren't fixed by touching the token, so they stay plain text
	 * (see #214).
	 */
	private buildSyncErrorNoticeMessage(error: { type: string; message: string; details?: Record<string, unknown> }): string | DocumentFragment {
		const baseText = `Sync failed: ${error.message}`;
		if (error.type !== 'authentication') {
			return baseText;
		}
		const authSubtype = error.details?.authSubtype;
		if (authSubtype === 'rate_limited') {
			return baseText;
		}

		const fragment = document.createDocumentFragment();
		fragment.appendChild(document.createTextNode(baseText + ' '));

		if (authSubtype === 'sso_required') {
			const ssoUrl = error.details?.ssoUrl;
			if (typeof ssoUrl === 'string') {
				const link = document.createElement('a');
				link.href = ssoUrl;
				link.textContent = 'Authorize SSO';
				fragment.appendChild(link);
			}
			return fragment;
		}

		// No subtype — an actual credentials problem. Offer a next step rather than
		// just saying "check your token" with no way to act on it.
		const settingsLink = document.createElement('a');
		settingsLink.textContent = 'Open plugin settings';
		settingsLink.style.cursor = 'pointer';
		settingsLink.addEventListener('click', () => this.openPluginSettings());
		fragment.appendChild(settingsLink);

		return fragment;
	}

	checkSettingsConfigured(): boolean {
		this.refreshPat();
		const actionItems: Array<string> = [];
		if (this.settings.pat === "") {
			actionItems.push("provide GitHub personal access token");
		}
		if (this.settings.owner === "") {
			actionItems.push("select or enter a repository owner");
		}
		if (this.settings.repo === "") {
			actionItems.push("select or enter a repository to sync to");
		}
		if (this.settings.branch === "") {
			actionItems.push("select a branch to sync to");
		}

		if (actionItems.length > 0) {
			const initialMessage = "Settings not configured, please complete the following action items:\n" + actionItems.join("\n");
			const settingsNotice = new FitNotice(this.fit, ["static"], initialMessage);
			this.openPluginSettings();
			settingsNotice.remove("static");
			return false;

		}

		this.fit.loadSettings(this.settings);
		return true;
	}

	// use of arrow functions to ensure this refers to the FitPlugin class
	saveLocalStoreCallback = async (localStore: Partial<LocalStores>): Promise<void> => {
		this.localStore = {...this.localStore, ...localStore};
		await this.saveLocalStore();
	};

	// ============================================================================
	// BUSINESS LOGIC LAYER
	// ============================================================================

	/**
	 * Execute sync operation with plugin-level concerns:
	 * - Settings validation
	 * - Local store loading
	 * - Result processing (notifications, error formatting)
	 * - Notice updates
	 */
	private async executeSync(triggerType: 'manual' | 'auto'): Promise<SyncOutcome> {
		if (!this.checkSettingsConfigured()) {
			return { status: 'not-configured' };
		}
		await this.loadLocalStore();

		const syncStartTime = Date.now();
		fitLogger.log(`🚀 [SYNC START] ${triggerType === 'manual' ? 'Manual' : 'Auto'} sync requested`);

		const syncResult = await this.fitSync.sync(this.currentSyncNotice!, { isAutoSync: triggerType === 'auto' });

		if (syncResult.success) {
			const duration = Date.now() - syncStartTime;
			const totalOps = syncResult.changeGroups.reduce((sum, g) => sum + g.changes.length, 0);
			const hasConflicts = syncResult.clash.length > 0;

			fitLogger.log(
				`✅ [SYNC COMPLETE] ${hasConflicts ? 'Success with conflicts' : 'Success'}`,
				{
					duration: `${(duration / 1000).toFixed(2)}s`,
					totalOperations: totalOps,
					conflicts: syncResult.clash.length,
					...(totalOps > 0 && { changes: syncResult.changeGroups }),
					...(hasConflicts && { unresolvedConflicts: syncResult.clash })
				}
			);

			return { status: 'success', result: syncResult };
		} else {
			// Handle already-syncing case - rare race between isActive check and sync() call
			if (syncResult.error.type === 'already-syncing') {
				fitLogger.log('[Plugin] Sync already in progress (race)', { triggerType });
				return { status: 'already-syncing' };
			}

			// Generate user-friendly message from structured sync error
			const errorMessage = this.fitSync.getSyncErrorMessage(syncResult.error);

			// Log detailed error information for debugging AND to file
			fitLogger.log('[Plugin] Sync failed', {
				type: syncResult.error.type,
				message: errorMessage,
				details: syncResult.error.details || {}
			});

			console.error(`Sync failed: ${errorMessage}`, {
				type: syncResult.error.type,
				...(syncResult.error.details || {})
			});

			return {
				status: 'error',
				error: {
					type: syncResult.error.type,
					message: errorMessage,
					details: syncResult.error.details
				}
			};
		}
	}

	// ============================================================================
	// UI LIFECYCLE MANAGEMENT
	// ============================================================================

	/**
	 * Handle sync start event - manages UI state when a sync request begins.
	 * Only creates notice/animation on the first active request.
	 */
	private onSyncStart(triggerType: 'manual' | 'auto'): void {
		// Track this sync attempt
		this.activeSyncRequests++;
		if (triggerType === 'manual') {
			this.activeManualSyncRequests++;
		}

		// "Real" start = first request - create shared notice
		if (this.activeSyncRequests === 1) {
			this.currentSyncNotice = new FitNotice(
				this.fit,
				["loading"],
				triggerType === 'manual' ? "Initiating sync" : "Auto syncing",
				triggerType === 'manual' ? undefined : 0,  // Auto-sync: hide immediately on success
				triggerType === 'auto' && this.settings.autoSync === "muted"
			);
		}

		// Show animation if this is the first manual sync request
		if (triggerType === 'manual' && this.activeManualSyncRequests === 1) {
			this.fitSyncRibbonIconEl.addClass('animate-icon');
		}
	}

	/**
	 * Handles cleanup when a sync fails with an error.
	 * Unlike onSyncEnd, this does NOT nullify the notice reference,
	 * allowing error notices to remain visible until the user dismisses them.
	 */
	private onSyncError(triggerType: 'manual' | 'auto'): void {
		// Decrement counters
		this.activeSyncRequests--;
		if (triggerType === 'manual') {
			this.activeManualSyncRequests--;
		}

		// Clear animation when all manual sync attempts complete
		if (this.activeManualSyncRequests === 0) {
			this.fitSyncRibbonIconEl.removeClass('animate-icon');
		}

		// Note: We do NOT nullify this.currentSyncNotice here,
		// keeping the error notice alive for the user to dismiss manually.
	}

	/**
	 * Handle sync end event - manages UI state when a sync request completes.
	 * Only cleans up notice/animation on the last active request.
	 */
	private onSyncEnd(triggerType: 'manual' | 'auto'): void {
		// Decrement counters
		this.activeSyncRequests--;
		if (triggerType === 'manual') {
			this.activeManualSyncRequests--;
		}

		// "Real" end = last request completes - clean up shared notice
		// Note: executeSync already handled success/error display, we just clean up the reference
		if (this.activeSyncRequests === 0) {
			this.currentSyncNotice = null;
		}

		// Clear animation when all manual sync attempts complete
		if (this.activeManualSyncRequests === 0) {
			this.fitSyncRibbonIconEl.removeClass('animate-icon');
		}
	}

	// ============================================================================
	// COORDINATION LAYER (Decorator Pattern)
	// ============================================================================

	/**
	 * Wraps sync execution with UI lifecycle events (notice, animation).
	 * This is the "decorator" that adds UI coordination to the core sync operation.
	 */
	private async executeSyncWithUICoordination(triggerType: 'manual' | 'auto'): Promise<void> {
		fitLogger.log(`[Plugin] ${triggerType === 'manual' ? 'Manual' : 'Auto'} sync requested`);

		if (this.fitSync.isActive) {
			// A click during a sync is queued, not dropped: edits made since that sync started
			// would otherwise wait for the next timer tick.
			if (triggerType === 'manual' && !this.manualSyncQueued) {
				this.manualSyncQueued = true;
				new Notice('FIT: sync in progress, will sync again when it finishes.', 3000);
			}
			fitLogger.log('[Plugin] Sync already in progress', { triggerType, queued: triggerType === 'manual' });
			return;
		}

		this.lastSyncAttemptAt = Date.now();
		this.onSyncStart(triggerType);
		this.setSyncStatus('syncing');

		let outcome: SyncOutcome;
		try {
			outcome = await this.executeSync(triggerType);
		} catch (error) {
			// Catch any unhandled exceptions (programming errors, unexpected failures)
			const errorMsg = error instanceof Error ? error.message : String(error);
			const fullMessage = `Sync failed unexpectedly: ${errorMsg}`;

			fitLogger.log('[Plugin] Unhandled sync error', {
				error: errorMsg,
				stack: error instanceof Error ? error.stack : undefined
			});

			console.error(fullMessage, error);

			// Show error in notice and clean up state
			this.currentSyncNotice?.setMessage(fullMessage, true);
			this.onSyncError(triggerType);
			this.setSyncStatus('error');
			this.runQueuedManualSync();
			return;
		}

		// Handle all sync outcomes with centralized UI lifecycle management
		switch (outcome.status) {
			case 'success':
				// Record sync timestamp for status display
				this.localStore = { ...this.localStore, lastSyncedAt: Date.now() };
				void this.saveLocalStore();

				// Show optional notifications
				if (this.settings.notifyConflicts) {
					showUnappliedConflicts(outcome.result.clash);
				}
				if (this.settings.notifyChanges) {
					showFileChanges(
						outcome.result.changeGroups,
						undefined,
						this.settings.fileChangesNoticeDurationSec * 1000
					);
				}

				// Show success completion state in notice
				if (triggerType === 'auto') {
					this.currentSyncNotice!.remove(); // Auto-sync hides notice completely
				} else {
					this.currentSyncNotice!.remove("done"); // Manual shows success state briefly
				}

				// Clean up and nullify notice reference (success can nullify)
				this.onSyncEnd(triggerType);
				this.conflictCount = outcome.result.clash.length;
				this.setSyncStatus(this.conflictCount > 0 ? 'conflicts' : 'idle');
				break;

			case 'already-syncing':
				// Rare race: passed isActive check but sync() was claimed before we reached it.
				// onSyncStart already ran, so undo its counter increment.
				this.onSyncEnd(triggerType);
				// The sync that won the race owns the status; it sets it itself when it finishes.
				if (!this.fitSync.isActive) {
					this.setSyncStatus(this.conflictCount > 0 ? 'conflicts' : 'idle');
				}
				break;

			case 'not-configured':
				// Settings check failed, sync didn't start
				// No notice to clean up (onSyncStart didn't create one if settings invalid)
				this.onSyncError(triggerType);
				this.setSyncStatus('idle');
				break;

			case 'error':
				// Show sticky error notice
				this.currentSyncNotice!.setMessage(this.buildSyncErrorNoticeMessage(outcome.error), true);

				// Clean up state WITHOUT nullifying the error notice reference
				this.onSyncError(triggerType);
				this.setSyncStatus('error');
				break;
		}

		this.runQueuedManualSync();
	}

	/** A manual sync asked for while another sync ran is run once that one finishes. */
	private runQueuedManualSync(): void {
		if (!this.manualSyncQueued || this.fitSync.isActive) return;
		this.manualSyncQueued = false;
		void this.executeSyncWithUICoordination('manual');
	}

	// ============================================================================
	// PUBLIC ENTRY POINTS (User-triggered sync operations)
	// ============================================================================

	/**
	 * Entry point: User clicks ribbon icon or uses command palette
	 */
	triggerManualSync = async (): Promise<void> => {
		await this.executeSyncWithUICoordination('manual');
	};

	private async explainSyncStatus(): Promise<void> {
		if (!this.checkSettingsConfigured()) return;
		// Reload so status reflects disk state even if user hasn't synced since startup.
		await this.loadLocalStore();
		this.fit.loadLocalStore(this.localStore);

		const explanation = await this.fitSync.explainStatus();

		const { owner, repo, autoSync, checkEveryXMinutes, githubHost } = this.settings;
		const sha = this.localStore.lastFetchedCommitSha;
		const commitUrl = (owner && repo && sha)
			? treeUrl(githubHost, owner, repo, sha)
			: null;
		const autoSyncInfo: AutoSyncInfo = {
			enabled: autoSync !== 'off',
			intervalMinutes: checkEveryXMinutes,
			lastSyncedAt: this.localStore.lastSyncedAt ?? null,
		};

		const renderable = renderExplanation(explanation, { commitUrl, autoSyncInfo });
		new FitStatusModal(this.app, renderable).open();
	}

	loadRibbonIcons() {
		// Pull from remote then Push to remote if no clashing changes detected during pull
		// TODO: Update title from "GitHub" to selected remote service when other services are supported.
		this.fitSyncRibbonIconEl = this.addRibbonIcon('github', 'Sync to GitHub', this.triggerManualSync);
		this.fitSyncRibbonIconEl.addClass('fit-sync-ribbon-el');
	}

	/**
	 * Desktop status bar entry showing the last sync outcome; click to sync.
	 * Obsidian mobile has no status bar, so mobile relies on the note header button instead.
	 */
	loadStatusBar(): void {
		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass('fit-status-bar', 'mod-clickable');
		this.registerDomEvent(this.statusBarEl, 'click', () => { void this.triggerManualSync(); });
		this.registerInterval(window.setInterval(() => this.renderStatusBar(), STATUS_BAR_REFRESH_MS));
		this.renderStatusBar();
	}

	private setSyncStatus(status: SyncStatus): void {
		this.syncStatus = status;
		this.renderStatusBar();
		for (const button of this.noteSyncButtons.values()) {
			button.toggleClass('fit-syncing', status === 'syncing');
		}
	}

	private renderStatusBar(): void {
		const el = this.statusBarEl;
		if (!el) return;
		let text: string;
		let icon: string;
		switch (this.syncStatus) {
			case 'syncing':
				text = 'Syncing…';
				icon = 'refresh-cw';
				break;
			case 'error':
				text = 'Sync failed';
				icon = 'alert-triangle';
				break;
			case 'conflicts':
				text = `${this.conflictCount} conflict${this.conflictCount === 1 ? '' : 's'}`;
				icon = 'git-merge';
				break;
			default: {
				const last = this.localStore?.lastSyncedAt;
				text = last ? `Synced ${formatElapsed(Date.now() - last)}` : 'Not synced yet';
				icon = 'check';
			}
		}
		el.empty();
		const iconEl = el.createSpan({ cls: 'fit-status-icon' });
		setIcon(iconEl, icon);
		el.createSpan({ text: ` ${text}` });
		el.toggleClass('fit-syncing', this.syncStatus === 'syncing');
		el.setAttribute('aria-label', 'FIT: click to sync now');
	}

	/**
	 * Adds (or removes, per showNoteSyncButton) a sync button to the header of every open tab:
	 * notes, empty "New tab" pages, canvases and so on. Sidebar panels are skipped.
	 * Called on every layout change so new tabs and panes get one too.
	 */
	refreshNoteSyncButtons = (): void => {
		const views = new Set<ItemView>();
		if (this.settings?.showNoteSyncButton) {
			this.app.workspace.iterateRootLeaves(leaf => {
				if (leaf.view instanceof ItemView) views.add(leaf.view);
			});
		}
		for (const [view, button] of this.noteSyncButtons) {
			if (!views.has(view)) {
				button.remove();
				this.noteSyncButtons.delete(view);
			}
		}
		for (const view of views) {
			if (this.noteSyncButtons.has(view)) continue;
			const button = view.addAction('refresh-cw', 'Sync with GitHub', () => { void this.triggerManualSync(); });
			button.addClass('fit-note-sync-button');
			button.toggleClass('fit-syncing', this.syncStatus === 'syncing');
			this.noteSyncButtons.set(view, button);
		}
	};

	/**
	 * Entry point: Obsidian came back to the foreground, or the network came back.
	 * Mobile OSes suspend timers while the app is in the background, so without this a phone
	 * shows stale notes until the next interval tick after reopening.
	 */
	handleResume = (): void => {
		if (!this.settings?.syncOnResume || document.visibilityState !== 'visible') return;
		if (this.settings.autoSync !== 'on' && this.settings.autoSync !== 'muted') return;
		if (this.fitSync?.isActive) return;
		// Throttle by the last attempt, not the last success: a failing sync (offline, rate
		// limited, #456) would otherwise run again on every app switch.
		const last = Math.max(this.lastSyncAttemptAt, this.localStore?.lastSyncedAt ?? 0);
		if (Date.now() - last < RESUME_SYNC_MIN_GAP_MS) return;
		if (!this.checkSettingsConfigured()) return;
		fitLogger.log('[Plugin] Resume sync requested');
		void this.executeSyncWithUICoordination('auto');
	};

	/**
	 * Entry point: Scheduled sync triggered (usually via timer)
	 */
	async handleAutoSyncTimer() {
		// The timer's promise is not awaited, so an error escaping here would be an unhandled
		// rejection that never reaches the debug log. Only logged: showing a notice each tick is a
		// separate decision (#450).
		try {
			if (!(this.settings.autoSync === "off") && this.checkSettingsConfigured()) {
				if (this.settings.autoSync === "on" || this.settings.autoSync === "muted") {
					await this.executeSyncWithUICoordination('auto');
				} else if (this.settings.autoSync === "remind") {
					const { changes } = await this.fit.getRemoteChanges();
					if (changes.length > 0) {
						const initialMessage = "Remote update detected, please pull the latest changes.";
						const intervalNotice = new FitNotice(this.fit, ["static"], initialMessage);
						intervalNotice.remove("static");
					}
				}
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			fitLogger.log('[Plugin] Auto-sync timer failed', {
				...(error instanceof VaultError && { type: error.type }),
				message,
				...(error instanceof VaultError && { details: error.details || {} }),
			});
			console.error(`Auto-sync timer failed: ${message}`, error);
		}
	}

	/**
	 * Entry point: app launch — one-shot full sync when the user opted in
	 * ("Sync on open", #65). Independent of the autoSync interval setting.
	 * Mirrors handleAutoSyncTimer's guard structure, including the
	 * not-configured prompt.
	 */
	async handleSyncOnOpen(): Promise<void> {
		if (!this.settings?.syncOnOpen) return;
		if (this.checkSettingsConfigured()) {
			await this.executeSyncWithUICoordination('auto');
		}
	}

	/**
	 * Register vault event listeners driving the auto-sync triggers.
	 * registerEvent() auto-unregisters them on plugin unload.
	 */
	registerVaultEvents(): void {
		this.registerEvent(this.app.vault.on('modify', this.onVaultFileSaved));
		this.registerEvent(this.app.workspace.on('layout-change', this.refreshNoteSyncButtons));
		this.registerDomEvent(document, 'visibilitychange', this.handleResume);
		this.registerDomEvent(window, 'online', this.handleResume);
	}

	/**
	 * Entry point: a vault file was written to disk (Ctrl+S, vim :w, editor
	 * autosave on blur, or a mobile save). Debounced so a burst of saves
	 * coalesces into one full auto sync. The isActive guard is load-bearing:
	 * FIT's own pull writes fire 'modify' too (LocalVault.applyChanges uses
	 * vault.modify/create), so without it every sync would re-arm a redundant
	 * no-op sync 30 seconds later.
	 */
	onVaultFileSaved = (_file: TAbstractFile): void => {
		if (!this.settings?.syncOnSave || this.fitSync?.isActive) return;

		if (this.saveSyncDebounceTimer !== null) {
			window.clearTimeout(this.saveSyncDebounceTimer);
		}
		this.saveSyncDebounceTimer = window.setTimeout(() => {
			this.saveSyncDebounceTimer = null;
			// Re-check at fire time: settings can be toggled off (or a sync
			// started) during the debounce window; the entry-time guard above
			// only covered the moment the save landed.
			if (!this.settings?.syncOnSave || this.fitSync?.isActive) return;
			void this.executeSyncWithUICoordination('auto');
		}, SAVE_SYNC_DEBOUNCE_MS);
	};

	async startOrUpdateAutoSyncInterval() {
		// Clear existing interval if it exists
		if (this.autoSyncIntervalId !== null) {
			window.clearInterval(this.autoSyncIntervalId);
			this.autoSyncIntervalId = null;
		}

		// Check remote every X minutes (set in settings)
		this.autoSyncIntervalId = window.setInterval(async () => {
			await this.handleAutoSyncTimer();
		}, this.settings.checkEveryXMinutes * 60 * 1000);
	}

	async onload() {
		try {
			// Initialize logger with vault and plugin directory for cross-platform diagnostics
			// This is done first so the logger is available if later initialization steps fail.
			if (this.manifest.dir) {
				fitLogger.configure(this.app.vault, this.manifest.dir);
			}

			await this.loadSettings();
			fitLogger.setEnabled(this.settings.enableDebugLogging);

			fitLogger.log('[Plugin] Starting plugin initialization');

			await this.loadLocalStore();

			Encryption.init(this);

			this.githubConnection = this.settings.pat
				? new GitHubConnection(this.settings.pat, this.settings.githubHost)
				: null;
			this.fit = new Fit(this.settings, this.localStore, this.app.vault, this.manifest.dir ?? undefined);
			this.fitSync = new FitSync(this.fit, this.saveLocalStoreCallback);
			this.settingTab = new FitSettingTab(this.app, this);
			this.loadRibbonIcons();
			this.loadStatusBar();

			// Add command to command palette for fit sync
			this.addCommand({
				id: 'fit-sync',
				name: 'Fit Sync',
				callback: this.triggerManualSync
			});

			this.addCommand({
				id: 'fit-explain-status',
				name: 'Explain sync status',
				callback: () => this.explainSyncStatus()
			});

			// This adds a settings tab so the user can configure various aspects of the plugin
			this.addSettingTab(this.settingTab);

			// register interval to repeat auto check
			await this.startOrUpdateAutoSyncInterval();

			this.registerVaultEvents();
			this.app.workspace.onLayoutReady(this.refreshNoteSyncButtons);

			// One-shot sync at launch when opted in; not awaited so a slow
			// network never delays vault load.
			void this.handleSyncOnOpen();

			fitLogger.log('[Plugin] Plugin initialization completed successfully');
		} catch (error) {
			handleCriticalError('Plugin failed to load', error, {
				logger: fitLogger,
				showNotice: true
			});
			throw error;
		}
	}

	onunload() {
		for (const button of this.noteSyncButtons.values()) button.remove();
		this.noteSyncButtons.clear();
		if (this.saveSyncDebounceTimer !== null) {
			window.clearTimeout(this.saveSyncDebounceTimer);
			this.saveSyncDebounceTimer = null;
		}
		if (this.autoSyncIntervalId !== null) {
			window.clearInterval(this.autoSyncIntervalId);
			this.autoSyncIntervalId = null;
		}
	}

	async loadSettings() {
		const userSetting = await this.loadData();
		const settings = Object.assign({}, DEFAULT_SETTINGS, userSetting);
		const settingsObj: FitSettings = (Object.keys(DEFAULT_SETTINGS) as Array<keyof FitSettings>).reduce(
			(obj, key: keyof FitSettings) => {
				if (settings.hasOwnProperty(key)) {
					if (key == "checkEveryXMinutes" || key == "fileChangesNoticeDurationSec") {
						obj[key] = Number(settings[key]);
					}
					else if (key === "notifyChanges" || key === "notifyConflicts" || key === "enableDebugLogging" || key === "syncHiddenFiles" || key === "syncOnSave" || key === "syncOnOpen" || key === "syncOnResume" || key === "showNoteSyncButton") {
						obj[key] = Boolean(settings[key]);
					}
					else {
						obj[key] = settings[key];
					}
				}
				return obj;
			}, {} as FitSettings);
		this.settings = settingsObj;

		await this.migratePatToSecretStorage(userSetting);
		await this.migrateObsidianSyncRules(userSetting);
	}

	/**
	 * Moves a plaintext token from an older version's data.json into secret storage, then
	 * resolves the stored secret name to the runtime token. The plaintext is only dropped once
	 * the secret reads back, so a failed store keeps it for the next load.
	 */
	private async migratePatToSecretStorage(userSetting: unknown): Promise<void> {
		const store = this.app.secretStorage;
		if (this.settings.pat) {
			const name = storeLegacyPat(store, this.settings.pat);
			if (name === null) {
				fitLogger.log('⚠️ [Plugin] Could not move the GitHub token to secret storage; keeping it in data.json for now.');
				return;
			}
			this.settings.patSecretName = name;
			// userSetting carries the sync state fields saved alongside settings; keep them, minus the token.
			const stored: Record<string, unknown> = { ...(userSetting as object) };
			delete stored.pat;
			await this.saveData({ ...stored, ...this.settingsWithoutPat() });
			return;
		}
		this.settings.pat = readPat(store, this.settings.patSecretName);
	}

	/**
	 * Re-reads the token so a change made in Obsidian's secret settings applies to the next sync
	 * and to the settings page's GitHub connection.
	 * Without a secret name the token is a plaintext one whose migration failed: leave it alone.
	 */
	private refreshPat(): void {
		if (!this.settings.patSecretName) return;
		this.settings.pat = readPat(this.app.secretStorage, this.settings.patSecretName);
		this.updateGithubConnection();
	}

	/**
	 * What data.json holds: settings plus sync state. The token is left out once a secret backs it;
	 * a plaintext token with no secret (failed migration) is kept rather than lost.
	 */
	private persistedData() {
		const keepPlaintext = !this.settings.patSecretName;
		return {
			...this.settingsWithoutPat(),
			...(keepPlaintext ? { pat: this.settings.pat } : {}),
			...this.localStore,
		};
	}

	private settingsWithoutPat(): Partial<FitSettings> {
		const settings: Partial<FitSettings> = { ...this.settings };
		delete settings.pat;
		return settings;
	}

	/**
	 * One-time migration from the retired 1.6.0-alpha.1 obsidianSyncRules settings toggle.
	 * That mechanism had exactly one strategy ("replace" = whole-file byte sync), which is
	 * exactly what .fitattributes.json's format:"text" is — so migration is mechanical:
	 * write a format:"text" entry for every previously-toggled path. See docs/sync-logic.md
	 * § Migrating from obsidianSyncRules.
	 */
	private async migrateObsidianSyncRules(userSetting: unknown): Promise<void> {
		const legacyRules = (userSetting as { obsidianSyncRules?: Record<string, unknown> } | undefined)
			?.obsidianSyncRules;
		if (!legacyRules || Object.keys(legacyRules).length === 0) return;

		let current: FitAttributesFile = {};
		try {
			const text = await this.app.vault.adapter.read(FITATTRIBUTES_PATH);
			// Only migrate into a file we can interpret in full: rewriting one with
			// a bad rule or bad JSON would erase what the user wrote.
			if (text.trim() !== '') {
				const parsed = parseFitAttributes(text);
				if (!parsed.ok || parsed.invalidRules.length > 0) {
					fitLogger.log('⚠️ [Plugin] Skipping obsidianSyncRules migration: existing .fitattributes.json is not fully valid.');
					// The next save drops the legacy setting, so this cannot be retried. Paths the
					// file already configures validly need nothing added (and keep their own choice).
					const unmigrated = Object.keys(legacyRules).filter(path => !(parsed.ok && parsed.value[path]));
					if (unmigrated.length > 0) {
						new Notice(
							'FIT: could not move your old .obsidian/ sync settings to .fitattributes.json because the existing file is not fully valid. ' +
							`Fix it, then add { "format": "text" } entries for: ${unmigrated.join(', ')}`,
							0
						);
					}
					return;
				}
				current = parsed.value;
			}
		} catch { /* .fitattributes.json doesn't exist locally yet */ }

		let migratedAny = false;
		for (const path of Object.keys(legacyRules)) {
			if (current[path]) continue; // already configured — don't overwrite a deliberate choice
			current[path] = { format: 'text' };
			migratedAny = true;
		}
		if (!migratedAny) return;

		await this.app.vault.adapter.write(FITATTRIBUTES_PATH, JSON.stringify(current, null, '\t'));
		new Notice(
			'FIT: your .obsidian/ sync settings moved to .fitattributes.json (format: "text"). ' +
			'Review it at your vault root — this is a compatibility migration, not necessarily the ideal long-term config.',
			0
		);
	}

	// TODO: loadLocalStore and saveLocalStoreCallback are the persistence contract for all
	// sync state. Adding any new field to LocalStores requires updating BOTH parseLocalStore
	// and saveLocalStoreCallback — see fitPlugin.test.ts for coverage.
	// When adding a field: add it to parseLocalStore with a ?? default, add it to
	// saveLocalStoreCallback, and add a round-trip assertion to the test.
	async loadLocalStore() {
		this.localStore = parseLocalStore(await this.loadData());
	}

	// allow saving of local stores property, passed in properties will override existing stored value
	async saveLocalStore() {
		await this.saveData(this.persistedData());
		// sync local store to Fit class as well upon saving
		this.fit.loadLocalStore(this.localStore);
	}

	async saveSettings() {
		await this.saveData(this.persistedData());
		// update auto sync interval with new setting
		this.startOrUpdateAutoSyncInterval();
		// sync settings to Fit class as well upon saving
		this.fit.loadSettings(this.settings);
		this.updateGithubConnection();
	}

	/** Rebuilds the GitHubConnection only when the token or host changed. */
	private updateGithubConnection(): void {
		if (this.settings.pat !== this.lastGithubConnectionPat
			|| this.settings.githubHost !== this.lastGithubConnectionHost) {
			if (this.settings.pat) {
				this.githubConnection = new GitHubConnection(this.settings.pat, this.settings.githubHost);
				this.lastGithubConnectionPat = this.settings.pat;
				this.lastGithubConnectionHost = this.settings.githubHost;
			} else {
				this.githubConnection = null;
				this.lastGithubConnectionPat = null;
				this.lastGithubConnectionHost = null;
			}
		}
	}
}

/** "just now", "5m ago", "3h ago", "2d ago" */
function formatElapsed(ms: number): string {
	const minutes = Math.floor(ms / 60000);
	if (minutes < 1) return 'just now';
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}
