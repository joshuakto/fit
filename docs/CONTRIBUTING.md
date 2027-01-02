# FIT Developer Guide

Developer documentation for the FIT (File gIT) Obsidian plugin.

## Quick Start

```shell
git clone https://github.com/joshuakto/fit.git
cd fit && npm install
npm run dev
```

**Hooks (recommended):** Run lint, typecheck, and tests automatically via git hooks.

1. Install [hk](https://hk.jdx.dev) and [pkl](https://pkl-lang.org/main/current/pkl-cli/index.html#installation) via your package manager:
   - macOS: `brew install hk`
   - Arch Linux: `yay -S hk-bin pkl-bin`
   - Other: see [hk installation docs](https://hk.jdx.dev/installation.html)
2. Register the git hooks: `hk install`

After this, `git push` will run lint, typecheck, and tests, blocking the push on failure and matching what CI checks.

If you use [jj](https://jj-vcs.github.io/jj/), install [jj-hooks](https://crates.io/crates/jj-hooks) to trigger git hooks from jj operations.

**Unit Tests**: Run `npm test` to execute unit tests (Vitest), or `npm run test:watch` for development with file watching.

**E2E Tests**: Run `npm run test:e2e` for desktop tests, `npm run test:android` for Android tests. See `test/README.md` for detailed setup and troubleshooting.

**Manual testing**: Copy `main.js`, `styles.css`, `manifest.json` to `.obsidian/plugins/fit/` in a test vault.

## Documentation

- **[architecture.md](./architecture.md)** - System design, data flow, component relationships
- **[sync-logic.md](./sync-logic.md)** - SHA caching, change detection, conflict resolution, edge cases
- **[api-compatibility.md](./api-compatibility.md)** - Web API safety, cross-platform compatibility, forbidden patterns
- **[sync-scenario-matrix.md](./sync-scenario-matrix.md)** - Sync scenarios and which tests cover them
- **[sync-performance-inventory.md](./sync-performance-inventory.md)** - Where sync spends network and local cost
- **[guidelines/testing.md](./guidelines/testing.md)** - Testing standards

## Roadmap & Priorities

### Upcoming Release
**Milestone**: [1.6](https://github.com/joshuakto/fit/milestone/3)

Check the milestone for upcoming release priorities and progress.

### Long-Term Strategic Priorities

_These priorities operationalize the philosophy in [architecture.md § Design Principles](./architecture.md#design-principles) (never lose data, minimize forced user intervention, conservative opt-in, minimize sync churn)._

**🛡️ Core Stability** (always active):
- **Data loss prevention** - Filesystem safety, reliable deletion handling
- **Sync reliability** - Handle edge cases, large files, encoding issues
- **Error diagnostics** - Clear per-file error feedback, actionable messages
- **Performance** - Fast syncs, efficient API usage, mobile optimization

**🚀 Platform Expansion**:
- **Selective `.obsidian/` sync** - shipped in 1.6; remaining: array-valued fields
- **Multi-platform backends** - GitLab or Gitea
- **Multi-repo sync** - Multiple vaults or vault partitions

**🔒 Security & Privacy**:
- **Encrypted PAT storage** - Platform-native keychains (Keychain, Credential Manager)
- **End-to-end encryption** - Optional encrypted remote storage

**💡 User Experience**:
- **Conflict resolution UX** - Auto-merge, resolution strategies, better workflows
- **Auto-sync triggers** - On save / on open (shipped, #65); remaining: per-trigger tuning
- **Settings UI improvements** - Visual examples, notification customization

**🔧 Developer Experience**:
- **E2E testing** - Real Obsidian environment tests
- **Performance benchmarking** - Automated regression detection

### Browse Issues by Category

**By priority:**
- [Current milestone](https://github.com/joshuakto/fit/milestone/3) - Active release work
- [Help wanted](https://github.com/joshuakto/fit/labels/help%20wanted) - Community contribution opportunities
- [Good first issue](https://github.com/joshuakto/fit/labels/good%20first%20issue) - Newcomer-friendly tasks

**By type:**
- [Bugs](https://github.com/joshuakto/fit/labels/bug) - Reported issues
- [Enhancements](https://github.com/joshuakto/fit/labels/enhancement) - Feature requests
- [Documentation](https://github.com/joshuakto/fit/labels/documentation) - Docs improvements
- [Needs reproduction](https://github.com/joshuakto/fit/labels/needs-repro) - Awaiting user data

**By platform:**
- [Mobile](https://github.com/joshuakto/fit/labels/mobile) - Mobile-specific issues

## Getting Help

- **Questions**: [GitHub Discussions](https://github.com/joshuakto/fit/discussions)
- **Bugs**: [GitHub Issues](https://github.com/joshuakto/fit/issues)
- **Test failures**: See `test/README.md` for E2E test troubleshooting tips

## Contributing

### Pull Request Process

1. **Create feature/bug branch** from `main`
2. **Make your changes** following existing code patterns
3. **Create PR** with clear description

All PRs are automatically checked by GitHub Actions for:
- ✅ Code linting and formatting
- ✅ TypeScript compilation
- ✅ Unit test execution
- ✅ E2E test execution (desktop)
- ✅ E2E test execution (Android)
- 📊 Test coverage reporting (informational)
- 🔍 Security scanning via CodeQL

Please try to avoid breaking functionality (on desktop or mobile), and test major changes to ensure they work correctly.

### Security Requirements

- **Validate user inputs**
- **Don't log Personal Access Tokens (PATs)**
- **Don't upload sensitive files** such as plugin settings files that may contain secrets without explicit user authorization

### Key Guidelines

- **Follow existing patterns** in the codebase
- **Handle errors gracefully** especially for GitHub API calls
- **Preserve user data** during sync conflicts
- **Test edge cases** (large files, network issues, invalid credentials)
- **Mobile compatibility is normative, not optional** — no Node.js built-ins, no `Buffer`, no non-fatal `TextDecoder`. See [api-compatibility.md](./api-compatibility.md) for the full list; violations cause silent failures or crashes on mobile. The one narrow exception mechanism is described there too

### Documentation

- **Update the docs in the same PR as a behavior change.** A change to sync logic or other user-visible behavior updates the docs that describe it: [sync-logic.md](./sync-logic.md) for how a mechanism works, [sync-scenario-matrix.md](./sync-scenario-matrix.md) for a scenario's row and the test backing it, [architecture.md](./architecture.md) for component structure, [api-compatibility.md](./api-compatibility.md) for allowed APIs. Test-only changes, refactors with no behavior change, and logging or UI text don't need doc updates.
- **`README.md` tracks the current stable release, not unreleased work.** When something is fixed or added in a beta or alpha but not yet in stable, leave the README sections describing the unfixed behavior in place (a note that the fix is in a beta is fine, but don't present beta status as general availability), and clean up stale bug or workaround sections only once the stable release ships.

## Release Process

**Rules that apply to all releases:**
- Version numbers never have a `v` prefix (`1.5.0`, not `v1.5.0`)
- `manifest.json` and `package.json` versions must always match
- Version bumps must be in **dedicated commits**, never mixed with feature or bug-fix changes
- The `main` branch manifest always shows the current **stable** version; pre-release versions never appear there

### Using the release script (maintainers)

`scripts/release.sh` automates the full release flow for all channels:

```shell
./scripts/release.sh alpha    # e.g. 1.5.0 → 1.6.0-alpha.1
./scripts/release.sh beta     # e.g. 1.6.0-alpha.3 → 1.6.0-beta.1
./scripts/release.sh stable   # e.g. 1.6.0-beta.2 → 1.6.0

./scripts/release.sh alpha 1.6.0-alpha.5   # explicit version override
```

The script runs pre-flight checks, bumps version files, commits and tags, pushes, and creates a draft GitHub release. The CI workflow `release-assets.yml` then builds and attaches `main.js`, `styles.css`, and `manifest.json` automatically, with a build provenance attestation for each (check one with `gh attestation verify main.js --repo joshuakto/fit`).

After the script completes:
1. **Stable only:** apply the pending README changes listed in [Pending README changes for next stable release](#pending-readme-changes-for-next-stable-release) below, then commit
2. Review and curate the auto-generated release notes on GitHub (comms step)
3. Publish the draft release
4. For stable: ask the head maintainer to post in [Announcements](https://github.com/joshuakto/fit/discussions/categories/announcements)
5. For alpha/beta: post in [Beta Testing](https://github.com/joshuakto/fit/discussions/categories/beta-testing)

### Version scheme

Pre-releases use `MAJOR.MINOR.PATCH-CHANNEL.N` (e.g. `1.6.0-alpha.1`, `1.6.0-beta.2`). The channel label (`alpha`/`beta`) appears in the version string but BRAT does not distinguish between them — both are delivered to anyone who enabled pre-release updates. Use `alpha` for incomplete milestone work and `beta` for feature-complete pre-releases approaching stable.

### How pre-releases reach BRAT users

BRAT detects pre-releases by the `prerelease` flag on GitHub Releases (not by the version string). Pre-release version bumps are **not pushed to `main`** — the version bump commit lives only in the release tag's ancestry, so `main`'s manifest always reflects the last stable version.

### Anti-Patterns

| ❌ Anti-pattern | Why it's a problem |
|---|---|
| Bumping version in a feature/bug PR | Blocks doc reviews and makes rollback harder; automated checks will reject it |
| `v` prefix on version tag (e.g. `v1.4.0`) | Breaks the Obsidian plugin registry and BRAT version detection |
| Bumping `manifest.json` on `main` before the GH Release exists | Plugin installed from `main` references a non-existent release ([#59](https://github.com/joshuakto/fit/issues/59)); automated checks will reject it |
| Beta version in `main`'s `manifest.json` | Exposes pre-release to all users; automated checks will reject it |
| `manifest.json` and `package.json` versions out of sync | Confuses tooling and reviewers; automated checks will reject it |

See [Obsidian Hub release guide](https://publish.obsidian.md/hub/04+-+Guides%2C+Workflows%2C+%26+Courses/Guides/How+to+release+a+new+version+of+your+plugin) for general Obsidian plugin release context.

---

## Pending README changes for next stable release

`README.md` is shipped as-is in the Obsidian community plugin directory, so it must always describe the current **stable** release — not unreleased changes sitting in `main` or beta. Upcoming features may be hinted at, but only clearly labeled as upcoming, never presented as already generally available.

Apply these manually when cutting stable, then clear the list. Add to this list as you ship features that change what README says.

- **Remove "still in beta" note**: delete the `**Note:** This plugin is still in beta...` line.
- **Fold the "Coming soon" section into the feature descriptions**: Explain Sync Status and sync on save / on open both shipped, so move each description (and the preview image) to where it belongs, then delete the `## Coming soon` block rather than losing the sync on save / on open text.
- **Update `.obsidian/` bullet** (under "NOT synced"): remove the `(selective opt-in coming in 1.6)` qualifier. Also reword the Security section's "FIT itself never syncs `.obsidian/`" to "by default" / "unless the path exists in your repo".
- **Convert the "Coming in the 1.6 release" callout** to present tense ("New in 1.6:"), and drop the "(coming in 1.6)" label on the "Advanced sync configuration" heading. Describe the other shipped merge behavior too: line-based text auto-merge, JSON auto-merge, and the `_fit/` re-check in Explain. Move canvas auto-merge into the conflict handling section as a permanent feature.
- **Retake the settings screenshot**: the current one predates 1.5 UI changes.
- **Update GitHub Enterprise Server note** (Setup section): reword "GitHub Enterprise Server support is coming soon." to state it is supported.
- **Clean up the v1.4 beta bug section** under Common Issues: stable is past 1.4, so drop the "update to v1.4 stable when available" advice.
- **Describe the new sync controls**: the opt-in "Sync on resume" and "Sync button in note header" settings (useful on mobile, where the ribbon is in the side menu and background timers are paused), the desktop status bar entry (last sync / syncing / failed / conflict count, click to sync), and that a manual sync requested during a running sync is queued.

---

## Code Quality

Please use your judgement and try to follow conventions from surrounding code to keep project quality high. Most critical project guidelines will be validated by GitHub checks on PRs, so there aren't too many strict requirements you need to follow.

**Linting**: Check for code style issues with `npm run lint` and automatically fix fixable issues with `npm run lint:fix`.

**Testing**: see [guidelines/testing.md](guidelines/testing.md).

**Rules**: review rules that apply to every change, from contributors and automated reviewers alike, live in [`rules/`](../rules/). Please follow all of them.

If you'd like to help set up more automated checking, there are a few quality aspects we don't have automated checks for but would like to:

- [ ] **ESLint rules** for more known problematic code patterns
- [ ] **Consistent documentation** to ensure comments and architecture docs stay up-to-date with code changes
