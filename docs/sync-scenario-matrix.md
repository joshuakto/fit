# Sync scenario matrix

Decision table mapping sync/merge correctness scenarios exhaustively across a small set of
dimensions, instead of reasoning about cases one at a time. A test suite alone can't answer
"what's *not* tested" - cross-cutting dimension combinations are easy to silently undercover even
when every individual axis has its own passing tests, which is how rule-disagreement bugs
(see the exceptional-path table's cross-device rule disagreement and self-clash rows) stay hidden. See
[sync-logic.md](./sync-logic.md) for the authoritative description of current behavior and
mechanism; this doc is the *test-planning* artifact, not a second copy of that reference. In
particular, sync-logic.md's § Sync Operation Types documents the per-file mechanism each row
below exercises, and its § Version Migration Safety / § Network Interruption cover two of the
compatibility factors below in more depth. For cost rather than correctness, see
[Sync Performance Inventory](./sync-performance-inventory.md) - a scenario can be ✅ here and
still be an unbounded-cost hot path there, which is why they're separate docs.

## Method

- **Dimensions first, values second.** Listing dimensions before rows surfaces hidden coupling
  early (e.g. path category and resolved-rule agreement only interact for `.obsidian/` paths -
  ordinary vault paths don't have a rule to disagree about).
- **"Don't-care" applies to inputs, never to outcomes.** A dimension combination can be
  irrelevant or inapplicable (e.g. rule agreement doesn't apply to ordinary vault paths - there's
  no rule to disagree about), and a whole category can be out of scope entirely (see Categories
  not modeled below). Once a row exists, though, its outcome is never "don't care" - every row
  resolves to a real test, a confirmed bug, or a reserved-for-unshipped-feature marker (below),
  with its Outcome stated in prose and never left implicit.
- **Pairwise (2-way) coverage is the default bar**, not full combinatorial explosion. Exhaustive
  (3-way+) treatment only where the failure mode is severe enough to warrant it.

## Dimensions

Each dimension's values are self-labeling on purpose - no bare "yes"/"no" cells anywhere below,
since a bare yes/no forces re-checking the column header to know what it means. If a cell needs
the header to be readable, the label is wrong.

| Dimension | Values | Notes |
|---|---|---|
| Resolved-rule agreement | 🟢 rules agree / 🟡 rules differ (fitattributes lag) | Whether local's resolution of its own bytes and remote's resolution of its own bytes actually diverge - not a raw config-value diff (configs can differ with identical resulting logical content, which isn't a clash). Version-driven rule drift is a related but distinct concern - see Known compatibility factors below. |
| Tracking state | 🆕 untracked, never observed / 👻 untracked, observed while ineligible / 👀 tracked | Onboarding state. Distinguishes true first-contact from the "was excluded, now eligible" reconcile case. |
| Local edit | ✏️ local edited / ⚪ local unchanged / 🗑️ local deleted / ❓ unknown (unreadable) / n/a | Unknown is never read as deleted or as unchanged. |
| Remote edit | ✏️ remote edited / ⚪ remote unchanged / 🗑️ remote deleted / n/a | |
| Pre-existing clash | 🔀 clash pending / ⚪ no clash | Must never be silently overridden by an unrelated reconcile/observe pass. |
| Mid-sync failure | ⚪ no failure / 💥 local write fails / 💥 local read fails / 💥 remote push skipped or rate-limited / 💥 fetch fails / 💥 remote head moves between fetch and push | Baseline must not advance past a confirmed operation - a documented invariant, easy to violate case-by-case. |
| Path category | ordinary vault path / hidden vault path (non-`.obsidian/`) / `.obsidian/` (`format:"text"`) / `.obsidian/` (`format:"json"`) / `.fitattributes.json` itself / `_fit/` itself / symlink (on disk, or a remote `mode 120000` entry) / gitignored path (ordinary or hidden, matched by a `.gitignore` rule) | `_fit/` is FIT's own scratchpad - unconditionally excluded both directions (`shouldSyncPath`), regardless of every other dimension, including on remote if another device or a manual git push puts real content there. Reflects the *resolved* category only - whether a path landed there via an explicit `.fitattributes.json` rule or a heuristic default doesn't change behavior, so it doesn't get a separate value here. `.canvas` is called out explicitly where it appears because it's the one path shape with a dedicated merge spec (id-keyed `nodes`/`edges` set-union, `mergeSpecForPath` in `jsonMerge.ts`) - it goes through the exact same `format:"json"` dispatch as any other JSON path, it just doesn't share the generic key-level spec everything else gets. `.fitattributes.json`'s own sync is a special case of every other dimension (self-clash on its own copy) rather than exempt from them. This is a real table column below, not just a Dimensions-table entry - a row should be identifiable from its input cells alone, without reading Status. |

### Categories not modeled here

High-level scenario categories deliberately outside this doc's scope entirely: whole axes this
matrix doesn't attempt to enumerate, not rows with a status. An item graduates out of this list
once it's actually modeled as a dimension or its own table; plugin-version upgrade/downgrade did
exactly that, into the Known compatibility factors table below.

- **Intricate JSON-merge design questions**, e.g. treating an arbitrary array field as an
  unordered set beyond `.canvas`'s hardcoded id-keyed mechanism, or targeting a field several
  levels deep once field-level masking exists. Real, undesigned, but a design-space question,
  not a scenario dimension.
- **Encryption-at-rest interactions.** `sync-logic.md` notes the SHA-parity fast path is skipped
  when encryption is enabled; this doc doesn't attempt to enumerate encrypted-vault scenarios
  separately.

## Tables of scenarios

Each row is one scenario family, split into an **Outcome** (the behavior, with a status marker) and a
**Test** (what validates it, plus mechanism links), so rows that share a behavior can say so instead
of repeating it. Rows are grouped by outcome rather than by path category, so a principle that holds
across categories reads as one block.

Status markers: ✅ correct behavior with a real test; 🔴 *confirmed wrong* behavior (a real bug, with a
test proving it - see Canvas delete-vs-edit below); 🚧 a row that can't be exercised yet because the
feature it depends on isn't built, or whose behavior is expected but has no test yet (not a bug claim
either way). There is deliberately no separate "untested, don't know" marker - per the Method
section above, every row must resolve to one of these, not sit in an unverified middle state.

Input cells (every column before Outcome) take, besides a single value:

- `n/a`: the dimension doesn't apply to this row.
- `any`: the outcome doesn't depend on this dimension; the Test cell says which values the tests cover.
- `a/b`: either value, with the same outcome (and normally one parameterized test).

`〃` means "same as the row above" (rows that share an outcome sit next to each other for this):

- **In Outcome**, only when the behavior would read word for word the same. Any difference gets
  its own Outcome. A short italic note after `〃` may say why this input reaches the same outcome.
- **In Test**, only when one test covers both rows naturally, typically a parameterized `it.each`
  with the same procedure and no conditionals. Otherwise each row names its own test.
- A `〃` Outcome with no test yet is a coverage gap, not a decision: its Test cell says `🚧 none yet`.

### Normal path (rules agree, no pending clash, no mid-sync failure)

| Path category | Tracking state | Local edit | Remote edit | Outcome | Test |
|---|---|---|---|---|---|
| `_fit/` itself | 👀 tracked | any | any | ✅ Never synced in either direction, whatever the content. A real `_fit/` path on remote (another device, or a manual git push) is cached in `lastFetchedRemoteShas` to detect future changes but never written locally, so there is no `_fit/_fit/` nesting. | `'should exclude 📁 _fit/ directory from sync operations'` covers a local edit and a remote edit. Internal wrinkle, not a correctness gap: `fitSync.ts` has a TODO noting this relies on a post-hoc `filterSyncedState` scrub rather than upfront filtering earlier in the pipeline - safe today, just not the cleanest shape |
| hidden vault path (non-`.obsidian/`) | 👀 tracked | ⚪ unchanged | ⚪ unchanged | ✅ Left alone this sync (no push, pull, deletion or clash), because the scan did not look at the path. | `'does not push a deletion for a baseline path this sync pruned'`. A baseline path (or its folder) pruned from the scan is not pushed as a deletion, see [sync-logic.md § Scan-time pruning vs. the stored baseline](./sync-logic.md#scan-time-pruning-vs-the-stored-baseline). A path the scan fails to list (logged) is reported the same way: `'reports a path whose listing fails as an orphaned scan prefix'` |
| hidden vault path (non-`.obsidian/`) | 👀 tracked | ⚪ unchanged | ✏️ edited | 〃 | `'does not pull a remote edit over a path this sync could not see'` |
| hidden vault path (non-`.obsidian/`) | 👀 tracked | ⚪ unchanged | 🗑️ deleted | 〃 | `'does not apply a remote deletion to a path this sync could not see'` |
| symlink on disk, regular file at the same path on remote | 🆕 untracked | ⚪ link present | ✏️ added/edited | 〃 *The ignored link's path has unknown scan coverage, so the remote change is dropped rather than written through the link.* | `'does not pull a remote edit over a path this sync could not see'` (covers an unscannable path in general, not a link specifically) |
| ordinary vault path | 👀 tracked | ⚪ unchanged | ✏️ edited | ✅ Remote edit pulled. | Exercised throughout `fitSync.realFit.test.ts`, e.g. `'should write remote hidden files directly when no local version exists'` |
| gitignored path (rule added after syncing) | 👀 tracked | ⚪ unchanged | ✏️ edited | 〃 *A rule only gates adding new paths, as in git, so a baselined path syncs like any tracked path.* | `'given a tracked path later matched by .gitignore and edited remotely, should pull the edit like any tracked path'` |
| hidden vault path (non-`.obsidian/`) | 🆕 untracked, never observed | n/a | ✏️ edited | ✅ Remote file written directly, since no local version exists. | `'should write remote hidden files directly when no local version exists (#...'` |
| gitignored path | 🆕 untracked, never observed | ⚪ no local file | ✏️ added | 〃 *A rule only gates what the local scan pushes.* | `'given a remote-only file at a path .gitignore matches, should pull it like any remote add'` |
| ordinary vault path | 👀 tracked | ✏️ edited | ⚪ unchanged | ✅ Local edit pushed. | Same file as the pull row above |
| gitignored path (rule added after syncing) | 👀 tracked | ✏️ edited | ⚪ unchanged | 〃 | `'given a tracked path later matched by .gitignore and edited locally, should push the edit like any tracked path'` |
| gitignored path (rule added after syncing) | 👀 tracked | ⚪ unchanged | ⚪ unchanged | ✅ No change reported and no phantom deletion in Explain; the sync notice lists the path as still syncing. | `'given a tracked $name path a new .gitignore rule matches, should report no change for it and list it as still syncing'`; `'... should tell the user in the sync notice that it is still syncing'` |
| gitignored path | 🆕 untracked, never observed | ⚪ local file present | n/a | ✅ Never pushed. | `'given a path never synced and matched by .gitignore, should never push it'` |
| `.obsidian/` (`format:"text"`) | 👀 tracked | 🗑️ deleted | ⚪ unchanged | ✅ Local deletion pushed. | `'deleting a tracked format:"text" .obsidian/ path locally pushes the deletion to remote'` (comparison case for the subset row below - same mechanism, predates `scope:"subset"` field-level masking) |
| `.obsidian/` (`format:"json"`, field-level masked, `scope:"subset"`) | 👀 tracked | 🗑️ deleted (while still under `scope:"subset"`) | ⚪ unchanged | 〃 *Fixed: it used to self-heal via re-pull. Mechanism: [sync-logic.md § `.fitattributes.json`](./sync-logic.md), Architecture note.* | `'deleting a tracked scope:"subset" path locally propagates the deletion to remote instead of self-healing via re-pull'` |
| gitignored path (rule added after syncing) | 👀 tracked | 🗑️ deleted | ⚪ unchanged | 〃 *The way to remove a path everywhere.* | `'given a tracked path later matched by .gitignore and deleted locally, should push the deletion'` |
| ordinary vault path (`.canvas`) | 👀 tracked | ✏️ edited | ✏️ edited, different node than local | ✅ Auto-merges without a clash file. | `'independent node additions on both sides auto-merge without a clash file'` and sibling merge tests |
| ordinary vault path (text or `.canvas`) | 👀 tracked | ✏️ edited | ✏️ edited, auto-mergeable (different lines, or different nodes) | ✅ The merge reaches the remote on the next sync, run straight away via `pendingPush`: the baseline keeps the pre-merge local SHA ([sync-logic.md § Baseline](./sync-logic.md#baseline)). *Fixed: the merged SHA used to be recorded, so the remote kept the other side's version until the file was edited again.* | `'pushes the merged note to the remote, so both sides end up identical'`, `'pushes the merged canvas to the remote on the next sync'` |
| ordinary vault path | 👀 tracked | ✏️ edited | ✏️ edited | ✅ Clash: local kept, remote copy saved to `_fit/`. | `'should report file as conflict when saved to _fit/ for any safety reason'` |
| ordinary vault path (`.canvas`) | 👀 tracked | ✏️ edited | ✏️ edited, same node as local | 〃 *Falls back after the merge finds the same node edited on both sides.* | `'same-node conflict (both sides edit same id): falls back to _fit/ clash file'` |
| `.obsidian/` (`format:"json"`, field-level masked, `scope:"subset"`) | 👀 tracked | ✏️ edited (masked) | ✏️ edited (masked) | 〃 | `'surfaces a subset-scope clash in the sync result clash array, not just pendingClashes'` |
| `.obsidian/` (`format:"json"`, field-level masked, `scope:"subset"`) | 👀 tracked | ⚪ unchanged (holds an untracked field) | ✏️ edited (remote widens the mask to include that field, with another value) | 〃 *The field's value was never synced because it was untracked at the last sync, so local's value is not overwritten.* | `'remote widening the mask over a field local already holds with another value clashes instead of overwriting local'` |
| `.obsidian/` (`format:"json"`, field-level masked, `scope:"subset"`) | 👀 tracked | ⚪ unchanged (holds an untracked field) | ✏️ edited (remote widens the mask to include that field, with the same value) | ✅ Pulls without a clash. A field the previous remote blob already tracked is an ordinary remote edit and pulls the same way. | `'remote widening the mask over a field local already holds with the same value syncs without a clash'` |
| gitignored path (rule added after syncing) | 👀 tracked | ✏️ edited | ✏️ edited | ✅ Clash: local kept, remote copy saved to `_fit/`. | `'given a tracked path later matched by .gitignore and edited on both sides, should keep the local edit and save the remote copy to _fit/'` |
| gitignored path | 🆕 untracked, never observed | ⚪ local file present | ✏️ added | 〃 *Untracked content is never overwritten.* | `'given a remote file at the path of a local file that .gitignore matches, should keep the local file and save the remote copy to _fit/'` |
| ordinary vault path | 👀 tracked | ✏️ edited | 🗑️ deleted | ✅ The local edit wins and is pushed back, since there is no remote copy to preserve (see [sync-logic.md § Conflict Types](./sync-logic.md)). The sync notice marks it "deleted remotely, but edited here, so kept and re-uploaded" so the undone deletion isn't silent (#474). | `'given a tracked file edited locally and deleted remotely, should push the local edit back instead of leaving the paths diverged'` |
| ordinary vault path (`.canvas`) | 👀 tracked | ✏️ edited | 🗑️ deleted (same node local edited) | 🔴 **Gap.** `mergeKeyedArrays` never consults base for a node id missing from one side - intended behavior is a real conflict (one side deleted, the other edited the same node), but it currently silently keeps local's edit as if remote had never touched it. | `jsonMerge.test.ts`'s `'remote deletion against a local edit of same item doesn't yet conflict (TODO)'` asserts today's actual (wrong) output directly, so it'll start failing the day this is fixed - that's the signal to update it, not a passing bar to preserve |
| `.obsidian/` (`format:"json"`, field-level masked, `scope:"subset"`) | 👀 tracked | 🗑️ deleted | ✏️ edited (tracked field) | ✅ Clashes instead of silently destroying remote's concurrent edit. | `'deleting a tracked scope:"subset" path locally while remote concurrently edits the tracked field clashes instead of silently deleting remote's edit'` |
| `.obsidian/` (`format:"text"`) | 👀 tracked | ✏️ edited | 🗑️ deleted | ✅ Ordinary clash (not an untrack), reported once and not recorded (known limitation, see the test). | `'treats a locally-edited .obsidian/ path as an ordinary clash (not an untrack...'` |
| `.obsidian/` (`format:"text"`) | 👀 tracked | n/a | 🗑️ deleted | ✅ Local file kept and untracked (a remote removal can mean "stop syncing", so it is never deleted or re-pushed), and the sync reports it left in place. | `'leaves an unedited .obsidian/ file on disk when remote removes it, instead of...'` |
| gitignored path (rule added after syncing) | 👀 tracked | ⚪/✏️ unchanged or edited | 🗑️ deleted | 〃 *It leaves the baseline, so a later sync treats the kept file as untracked. To delete it everywhere, delete it on each device.* | `'given a tracked path later matched by .gitignore, %s locally and deleted remotely, should keep the local file, untracked'` (parameterized over unchanged/edited); `'... should then treat the kept file as untracked'`; `'... should tell the user the local file was left in place'` |
| `.obsidian/` (`format:"text"`) | 🆕 untracked, never observed | n/a (local absent) | ✏️ edited (first content) | ✅ **Fresh-install / no-baseline default.** No prior `localShas`/`lastFetchedRemoteShas` entry for this path (true first contact, e.g. right after a plugin upgrade with no tracking history at all) - local-absent-remote-present reads as ADDED, not a deletion signal, same convention `resolveSubsetScopePath`'s own first-sync check (`priorRemoteSha === undefined && priorRawSha === undefined`) already uses. Two-sync shape (`isTracked` gate, see [sync-logic.md § Protected Paths](./sync-logic.md)). | `'syncs a previously-observed .obsidian/ file directly (not to _fit/) once tracked and format-eligible'` |
| `.obsidian/` (`format:"text"`) | 👻 untracked, observed while ineligible | ⚪ unchanged, matches remote already | n/a | ✅ Baseline re-established quietly, no push. | `'re-establishes a baseline quietly (no push) for a re-eligible path...'` |
| `.obsidian/` (`format:"text"`) | 👻 untracked, observed while ineligible | 🗑️ deleted while ineligible | n/a | ✅ Fresh content pulled. | `'pulls fresh content for a re-eligible path whose local file was deleted...'` |
| symlink, non-hidden (on disk only) | 🆕 untracked | ⚪ link present | n/a | ✅ Ignored and logged, never flattened into copies of its target. | `'adds an unindexed hidden path, but not an unindexed non-hidden one (which looks like a symlink)'` |
| symlink under a hidden path (on disk only) | 🆕 untracked | ⚪ link present | n/a | 🔴 **Gap.** `adapter.list` follows the link, so the scan admits flattened copies of the target (a cycle recurses until the OS link-depth limit). Bounded, not prevented. | Walk caps: `'hidden-path scan walk bounds (#389)'` |
| symlink, dangling, inside a hidden folder | 🆕 untracked | ⚪ link present | n/a | 🔴 **Gap.** The adapter rejects the whole listing, so the folder is skipped and surfaced as unlistable. Safe, but its other hidden files do not sync that sync. | `'logs a path whose listing fails instead of silently dropping it'` |
| symlink on remote (`mode 120000`), nothing local | 🆕 untracked | n/a | ✏️ added | 🔴 **Gap.** The remote read keeps only `path → sha`, so the entry looks like an ordinary file and is pulled as a regular file holding the target text. | Read half pinned by `'given a tree with a symlink entry (mode 120000), should not report it as an ordinary file (BUG: ...'` |
| symlink on remote (`mode 120000`), pulled earlier as a regular file | 👀 tracked | ✏️ edited | ⚪ unchanged | 🔴 **Gap.** The push writes the blob as `100644`, converting the remote symlink into a regular file. | `'given a symlink entry (mode 120000) and content pushed to its path, should not convert it to a regular file (BUG: ...'` |

Invariants: rule agreement is 🟢 agree, pre-existing clash is ⚪ no clash, and mid-sync failure is
⚪ no failure, every row - all three columns dropped.

### Exceptional path (rule disagreement, pending clash, and/or mid-sync failure)

| Path category | Rule agreement | Tracking state | Local edit | Remote edit | Pre-existing clash | Mid-sync failure | Outcome | Test |
|---|---|---|---|---|---|---|---|---|
| `.obsidian/` (`format:"text"`) | 🟢 agree | 👻 untracked, observed while ineligible | n/a | n/a | 🔀 clash pending | ⚪ no failure | ✅ The unresolved clash is not disturbed, even when the path also qualifies as a reconcile candidate (the exact guard this table's method would have demanded before shipping). | `'does not disturb an unresolved .obsidian/ clash even when the path also qualifies as a reconcile candidate'` |
| `.obsidian/` (`format:"json"`, field-level masked, `scope:"subset"`) | 🟡 differ (lag) | 👀 tracked | ⚪ unchanged | ✏️ edited (masked/partial under remote's rule) | ⚪ no clash | ⚪ no failure | ✅ **Rule-disagreement overwrite, fixed content-based (not rule-based).** `needsMaskedOverlayForPull` asks whether an opaque pull would drop a top-level key local's file has that remote's blob doesn't, independent of any `.fitattributes.json` metadata on either side - so it covers both triggers with one mechanism. See [sync-logic.md § `.fitattributes.json`](./sync-logic.md), "Cross-device rule disagreement". | Cross-device: `'cross-device rule disagreement: an opaque format:"text" pull that would drop an untracked local field is caught and overlaid instead, even with no remote .fitattributes.json at all'`. Single-device (both sides currently agree on the rule, but remote's blob predates that agreement, still shaped by this path's *previous* rule): `'single-device rule evolution: switching a path from scope:"subset" to format:"text" does not lose an untracked field on the next pull'` |
| `.fitattributes.json` itself | 🟡 differ (lag), self-referential | n/a | ✏️/⚪ either | ✏️/⚪ either | 🔀 clash mid-flight | ⚪ no failure | ✅ **Self-clash, same fix as the row above.** Local's live config always governs local's own decisions, remote's committed blob is fetched independently, and neither ever consults `_fit/.fitattributes.json`'s clash copy - so `.fitattributes.json` being mid-clash on itself can't corrupt routing for any other path. See [sync-logic.md § `.fitattributes.json`](./sync-logic.md), "Self-clash". | `'a pending self-clash on .fitattributes.json does not corrupt routing for another masked path clashing in the same sync'` exercises both at once: `.fitattributes.json` clashes as an ordinary whole file while a masked path's field clash in the same sync resolves normally |
| ordinary vault path | 🟢 agree | 👀 tracked | ❓ unknown (unreadable) | ⚪ unchanged | ⚪ no clash | 💥 local read fails | ✅ Left alone this sync (not pushed, deleted or overwritten) and keeps its baseline. The other files still sync, the notice lists it under "Sync incomplete", and it is retried every sync. Same rule for every path category ([sync-logic.md § Unreadable local files](./sync-logic.md#unreadable-local-files)). | `'given no remote change, should sync the other files, leave it alone and report it'`; baseline kept: `'given no remote change, should still push a later local deletion once it can be read, since its baseline was kept'` |
| `.obsidian/` (`format:"json"`, `scope:"subset"`) | 🟢 agree | 👀 tracked | ❓ unknown (unreadable) | ⚪ unchanged | ⚪ no clash | 💥 local read fails | 〃 *Fixed: a failed read used to count as "file absent" and pushed a remote deletion. Absence now needs a confirming stat.* | `'a baselined subset file whose local read fails is left alone this sync, not deleted from the remote'` |
| `.fitattributes.json` itself | 🟢 agree | 👀 tracked | ❓ unknown (unreadable) | ⚪ unchanged | ⚪ no clash | 💥 local read fails | ✅ Left alone as above, and no rules apply while it is unreadable, so the `.obsidian/` paths it enables stop syncing for that sync without being deleted from the remote. | `'given an unreadable .fitattributes.json, should not delete the tracked .obsidian/ files it enables from the remote'` |
| `.obsidian/` (`format:"text"`) | 🟢 agree | 👻 untracked, observed while ineligible (rule just re-added) | ❓ unknown (unreadable) | ⚪ unchanged | ⚪ no clash | 💥 local read fails | ✅ Left alone and retried: neither pulled over (as if absent) nor clashed (as if different). Once it reads, the ordinary reconcile applies. | `'leaves a re-eligible path alone while its local file cannot be read, then reconciles it once it can'` |
| any other tracked path (hidden, `.canvas`) | 🟢 agree | 👀 tracked | ❓ unknown (unreadable) | ⚪ unchanged | ⚪ no clash | 💥 local read fails | ✅ Left alone this sync (not pushed, deleted or overwritten) and keeps its baseline. The other files still sync, the notice lists it under "Sync incomplete", and it is retried every sync. Same rule for every path category ([sync-logic.md § Unreadable local files](./sync-logic.md#unreadable-local-files)). | 🚧 none yet |
| ordinary vault path | 🟢 agree | 👀 tracked | ✏️ edited | ⚪ unchanged | ⚪ no clash | 💥 local read fails after the scan, before the push | ✅ The edit is not pushed and keeps its pre-sync baseline, so it is retried next sync like a transient upload failure; the other files still sync. | `'given a local edit that becomes unreadable after the scan, should not push it and retry next sync'` |
| ordinary vault path | 🟢 agree | 👀 tracked | ❓ unknown (unreadable) | ✏️ edited | ⚪ no clash | 💥 local read fails | ✅ Clash: local kept, remote copy saved to `_fit/`, pending until resolved. | `'given a remote edit, should clash: keep the local file and save the remote copy to _fit/'` |
| `.obsidian/` (`format:"text"`) | 🟢 agree | 👀 tracked | ❓ unknown (unreadable) | ✏️ edited (blob still shaped by the path's previous `scope:"subset"` rule) | ⚪ no clash | 💥 local read fails | 〃 *Fixed: the opaque pull used to overwrite the unreadable file as if it had no fields to lose.* | `'an opaque format:"text" pull over a local file whose read fails clashes instead of overwriting it'` |
| any other tracked path (hidden, `.canvas`, `scope:"subset"`) | 🟢 agree | 👀 tracked | ❓ unknown (unreadable) | ✏️ edited | ⚪ no clash | 💥 local read fails | 〃 | 🚧 none yet |
| ordinary vault path | 🟢 agree | 👀 tracked | ❓ unknown (unreadable) | 🗑️ deleted | ⚪ no clash | 💥 local read fails | ✅ Clash without deleting the local file or writing a `_fit/` copy. | `'given a remote deletion, should clash without deleting the local file or writing a _fit/ copy'` |
| any other tracked path (hidden, `.canvas`, `scope:"subset"`) | 🟢 agree | 👀 tracked | ❓ unknown (unreadable) | 🗑️ deleted | ⚪ no clash | 💥 local read fails | 〃 | 🚧 none yet |
| ordinary vault path | 🟢 agree | 👀 tracked | ✏️ edited | ⚪ unchanged | ⚪ no clash | 💥 local write fails | ✅ Retried next sync instead of losing track of the file. | `'should retry a failed local delete next sync instead of losing track of...'` |
| ordinary vault path | 🟢 agree | 👀 tracked | ⚪ unchanged | ✏️ edited | ⚪ no clash | 💥 remote push skipped/rate-limited (unrelated file) | ✅ `localShas` cleared so the file is re-detected on the next sync. | `'rate-limited file: localShas cleared so it is re-detected on next sync'` and siblings |
| ordinary vault path | 🟢 agree | 👀 tracked | ✏️ edited | ⚪ unchanged | 🔀 clash pending | ⚪ no failure, sync repeated | ✅ The clash stays pending across syncs until resolved. | Clash lifecycle series `'A:'`...`'H:'` |
| ordinary vault path | 🟢 agree | 👀 tracked | ✏️ edited (merged by hand) | ✏️ edited | 🔀 clash pending | ⚪ no failure, `_fit/` copy deleted, real scan | ✅ The merge is pushed and no `_fit/` path is listed (`_fit/` is never listed as a change by a real scan). | `'given a clash the user merged by hand and whose _fit/ copy they deleted, should push the merge and list no _fit/ path'` (the push itself is clash test B) |
| ordinary vault path | 🟢 agree | 👀 tracked | 🗑️ deleted | ✏️ edited | 🔀 clash pending | ⚪ no failure, sync repeated | ✅ **Fixed (#283).** Doesn't fold into the row above - a delete/modify clash's own creation state (local absent, `_fit/` present) was indistinguishable from "user deleted local to resolve," so the very next sync silently pushed the deletion and cleaned up the `_fit/` copy with zero user action. Now left untouched. | `'I: delete/modify clash left untouched — next sync must NOT push the deletion or clear the pending clash (#283)'` |
| ordinary vault path | 🟢 agree | 🆕 untracked, never observed | n/a (absent locally) | ✏️ added by another device after this sync's fetch, before its push | ⚪ no clash | 💥 remote head moves between fetch and push | ✅ Pulled on the next sync: the baseline excludes anything the sync didn't fetch ([sync-logic.md § Baseline](./sync-logic.md#baseline), [§ Race Conditions](./sync-logic.md#race-conditions)). | `'pulls the file on the next sync instead of recording it as already fetched'` |
| ordinary vault path | 🟢 agree | 👀 tracked | ✏️ edited | ✏️ edited by another device after this sync's fetch, before its push | ⚪ no clash | 💥 remote head moves between fetch and push | ✅ Push refused with `remote_changed` before anything is committed; nothing written locally or persisted. The plugin's follow-up sync pulls the other edit, then merges, clashes or pushes as usual, so neither edit is lost ([sync-logic.md § Race Conditions](./sync-logic.md#race-conditions)). Fixed (#453): the push used to commit on top of the moved head and overwrite the other device's edit. | `'does not overwrite the other device\'s edit; the retry merges both'`; `scope:"subset"` lane: `'does not push a scope:"subset" edit over another device\'s mid-sync push of the same file (#453)'`; vault level: `'refuses to push when the branch moved past the commit the sync read'`, `'reports a non-fast-forward ref update as remote_changed'` |
| n/a (whole-sync failure, not path-specific) | 🟢 agree | 👀 tracked | n/a | n/a | n/a | 💥 fetch fails entirely this sync | ✅ Already a guaranteed no-op by `_doSync`'s error-path rollback (`fitSync.ts`); the test just confirms it. See [sync-logic.md § Network Interruption](./sync-logic.md), the "before commit created" case. | `'a whole-sync remote fetch failure leaves localShas/lastFetchedRemoteShas/protectedPathShas untouched'` |

Invariant: every row has at least one of rule disagreement, pending clash, or mid-sync failure -
that's what puts it here instead of the normal-path table.

### Known compatibility factors

Cases where the *stored baseline's own format* changes across plugin versions, independent of any
`.fitattributes.json` rule - doesn't fit the per-sync dimensions above, so it gets its own table.
Includes the plugin-version-upgrade/downgrade concern: a device on an old build and a
remote-observed path resolved under a newer build's defaults is the same shape of problem as a
rule-agreement mismatch (two sides resolve a path differently), just driven by code version
instead of config lag.

| Factor | Outcome | Test |
|---|---|---|
| Legacy `localSha` SHA-1 algorithm superseded by canonical `localShas` (`LocalVault.fileLegacySha1` vs `fileSha1`) | ✅ Extensively covered: legacy entries are promoted silently when unchanged, detected as ADDED when changed, re-promoted after a downgrade, and cleaned up when the file is gone. | `'localShas only (clean v2) — no migration, localSha empty'`, `'localSha only (legacy data) — localShas empty, localSha populated'`, `'both present (downgrade scenario) — both populated'`, `'unchanged file with legacy SHA — promoted silently, not in changes'`, `'changed file with legacy SHA — detected as ADDED, entry cleared'`, `'downgrade scenario (both fields) — re-promoted on match'`, `'orphaned legacy entry for deleted file — cleaned up'` |
| Tracking capability removed (setting toggle or version change stops seeing a previously-tracked file) | ✅ Remote files are not deleted; see [sync-logic.md § Version Migration Safety](./sync-logic.md). | `'must NOT delete remote files when tracking capabilities removed (version migration safety)'` |
| `obsidianSyncRules` (pre-1.6.0 alpha settings toggle) one-time migration to `.fitattributes.json` | ✅ A `format:"text"` entry is written per legacy path, with a Notice. See [sync-logic.md § Migrating from obsidianSyncRules](./sync-logic.md). | `fitPlugin.test.ts`'s `'FitPlugin.loadSettings — obsidianSyncRules migration'` block (4 tests: writes an entry per legacy path + Notice, doesn't overwrite an existing entry, merges into an existing file, no-op when nothing to migrate) |
| Heuristic format-default stability (`HEURISTIC_TEXT_EXTENSIONS` in `fitAttributes.ts`, and any future heuristic list alongside it, never shrink or change meaning across versions, so an already-tracked path's resolved rule can't flip on its own) | ✅ Today's default still works end-to-end (case-insensitive) through the actual sync pipeline, not just the parsing helper in isolation. Doesn't pin the list as append-only going forward, but "does today's default still work end-to-end" is the more meaningful claim anyway. | `fitSync.realFit.test.ts`'s `it.each(['.css', '.md', '.txt', '.CSS', '.Md'])('syncs a tracked %s path as format:"text" with no .fitattributes.json entry', ...)` |

## Test minimap

Partial listing of test names relevant to the scenario matrix:

```
fitSync.realFit.test.ts
└ FitSync
  ├ Protected path handling (📁 shouldSyncPath filtering)
  │ ├ 'should exclude 📁 _fit/ directory from sync operations'
  │ ├ 'syncs a tracked %s path as format:"text" with no .fitattributes.json entry' (.each)
  │ ├ 'leaves an unedited .obsidian/ file on disk when remote removes it, instead of...'
  │ ├ 'treats a locally-edited .obsidian/ path as an ordinary clash (not an untrack...'
  │ ├ 're-establishes a baseline quietly (no push) for a re-eligible path...'
  │ ├ 'pulls fresh content for a re-eligible path whose local file was deleted...'
  │ └ 'does not disturb an unresolved .obsidian/ clash even when the path also qualifies as a reconcile candidate'
  ├ 👻 Hidden file handling
  │ └ 'should write remote hidden files directly when no local version exists (#...'
  ├ Real LocalVault scan — .gitignore against tracked and untracked paths (ordinary and hidden)
  │ ├ untracked: 'given a path never synced ...', 'given a remote file at the path of a local file that .gitignore matches ...'
  │ └ tracked, rule added later: unchanged (and the sync notice), edited locally, deleted locally, edited remotely,
  │   edited on both sides, deleted remotely (kept untracked, reported)
  │ ├ 'given a remote-only file at a path .gitignore matches ...'
  │ └ 'given a clash the user merged by hand and whose _fit/ copy they deleted ...'
  ├ Hidden-path scan pruning — baseline safety (#389)
  │ ├ 'does not push a deletion for a baseline path this sync pruned'
  │ ├ 'does not pull a remote edit over a path this sync could not see'
  │ └ 'does not apply a remote deletion to a path this sync could not see'
  ├ 🚨 Data loss prevention (safety nets for bugs/migrations)
  │ ├ 'should report file as conflict when saved to _fit/ for any safety reason'
  │ ├ 'given a tracked file edited locally and deleted remotely, should push the local edit back instead of leaving the paths diverged'
  │ ├ clash lifecycle: pending resolution across multiple syncs
  │ │ └ 'A:' ... 'I:' series (remote-changes-during-clash, user-resolves variants, reload-survival, delete/modify #283)
  │ └ 'must NOT delete remote files when tracking capabilities removed (version migration safety)'
  ├ Per-File Error Handling
  │ └ 'should retry a failed local delete next sync instead of losing track of...'
  ├ rateLimitedPaths — transient upload failure retry
  │ └ 'rate-limited file: localShas cleared so it is re-detected on next sync'
  ├ Canvas auto-merge (#309)
  │ ├ 'independent node additions on both sides auto-merge without a clash file'
  │ └ 'same-node conflict (both sides edit same id): falls back to _fit/ clash file'
  ├ scope: "subset" field-level masking
  │ ├ 'surfaces a subset-scope clash in the sync result clash array, not just pendingClashes'
  │ ├ 'cross-device rule disagreement: an opaque format:"text" pull that would drop an untracked local field is caught and overlaid instead...'
  │ ├ 'single-device rule evolution: switching a path from scope:"subset" to format:"text" does not lose an untracked field on the next pull'
  │ ├ 'deleting a tracked scope:"subset" path locally propagates the deletion to remote instead of self-healing via re-pull'
  │ ├ 'deleting a tracked scope:"subset" path locally while remote concurrently edits the tracked field clashes instead of silently deleting remote's edit'
  │ ├ 'deleting a tracked format:"text" .obsidian/ path locally pushes the deletion to remote'
  │ ├ 'remote widening the mask over a field local already holds with another value clashes instead of overwriting local'
  │ ├ 'remote widening the mask over a field local already holds with the same value syncs without a clash'
  │ ├ 'first sync ever with pre-existing conflicting content on both sides clashes without a spurious merge attempt changing the outcome'
  │ └ 'a pending self-clash on .fitattributes.json does not corrupt routing for another masked path clashing in the same sync'
  ├ Whole-sync fetch failure
  │ └ 'a whole-sync remote fetch failure leaves localShas/lastFetchedRemoteShas/protectedPathShas untouched'
  └ SHA migration (localSha → localShas)
    ├ loadLocalStore field mapping
    │ ├ 'localShas only (clean v2) — no migration, localSha empty'
    │ ├ 'localSha only (legacy data) — localShas empty, localSha populated'
    │ └ 'both present (downgrade scenario) — both populated'
    └ getLocalChanges: per-file migration
      ├ 'unchanged file with legacy SHA — promoted silently, not in changes'
      ├ 'changed file with legacy SHA — detected as ADDED, entry cleared'
      ├ 'downgrade scenario (both fields) — re-promoted on match'
      └ 'orphaned legacy entry for deleted file — cleaned up'

localVault.test.ts
└ LocalVault › hidden-path scan walk bounds
  ├ 'adds an unindexed hidden path, but not an unindexed non-hidden one (which looks like a symlink)'
  ├ 'logs a path whose listing fails instead of silently dropping it'
  └ 'reports a path whose listing fails as an orphaned scan prefix'

remoteGitHubVault.test.ts
├ 'given a tree with a symlink entry (mode 120000), should not report it as an ordinary file (BUG: ...'
└ 'given a symlink entry (mode 120000) and content pushed to its path, should not convert it to a regular file (BUG: ...'
```

