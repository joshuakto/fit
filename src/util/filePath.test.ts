/**
 * Tests for FilePath type-safe path utilities
 */

import { describe, it, expect } from 'vitest';
import { FilePath, isUnderAnyPrefix, unsafeRemotePathReason } from './filePath';

describe('FilePath namespace', () => {
	describe('create', () => {
		it('creates FilePath from raw string', () => {
			const path = FilePath.create('notes/daily.md');
			expect(path).toBe('notes/daily.md');
		});

		it('normalizes to NFC form', () => {
			// Turkish characters in NFD (decomposed) form
			const nfdPath = "Merhaba dünya ıııııııİİİİ.md".normalize('NFD');
			const path = FilePath.create(nfdPath);

			// Should be NFC (composed) form
			const nfcExpected = "Merhaba dünya ıııııııİİİİ.md".normalize('NFC');
			expect(path).toBe(nfcExpected);
			expect(path).not.toBe(nfdPath); // Different from NFD input
		});

		it('handles ASCII paths unchanged', () => {
			const path = FilePath.create('README.md');
			expect(path).toBe('README.md');
		});

		it('handles paths with forward slashes', () => {
			const path = FilePath.create('folder/subfolder/file.md');
			expect(path).toBe('folder/subfolder/file.md');
		});
	});

	describe('getExtension', () => {
		it('extracts extension from simple filename', () => {
			const path = FilePath.create('document.md');
			expect(FilePath.getExtension(path)).toBe('md');
		});

		it('extracts extension from path with directories', () => {
			const path = FilePath.create('notes/daily/2024-01-01.md');
			expect(FilePath.getExtension(path)).toBe('md');
		});

		it('returns null for filename without extension', () => {
			const path = FilePath.create('README');
			expect(FilePath.getExtension(path)).toBeNull();
		});

		it('returns null for hidden files starting with dot (Python pathlib convention)', () => {
			const path = FilePath.create('.gitignore');
			expect(FilePath.getExtension(path)).toBeNull();
		});

		it('returns null for .DS_Store and similar dotfiles', () => {
			expect(FilePath.getExtension(FilePath.create('.DS_Store'))).toBeNull();
			expect(FilePath.getExtension(FilePath.create('.vscode'))).toBeNull();
		});

		it('DOES extract extension from hidden directory files', () => {
			// Files IN hidden directories still have extensions
			const path = FilePath.create('.obsidian/app.json');
			expect(FilePath.getExtension(path)).toBe('json');
		});

		it('handles multiple dots correctly (takes last segment)', () => {
			const path = FilePath.create('archive.tar.gz');
			expect(FilePath.getExtension(path)).toBe('gz');
		});

		it('handles binary extensions', () => {
			const path = FilePath.create('image.png');
			expect(FilePath.getExtension(path)).toBe('png');
		});
	});

	describe('isHidden', () => {
		it('detects files starting with dot', () => {
			expect(FilePath.isHidden(FilePath.create('.gitignore'))).toBe(true);
			expect(FilePath.isHidden(FilePath.create('.DS_Store'))).toBe(true);
		});

		it('detects files in hidden directories', () => {
			expect(FilePath.isHidden(FilePath.create('.obsidian/config.json'))).toBe(true);
			expect(FilePath.isHidden(FilePath.create('.obsidian/plugins/fit/main.js'))).toBe(true);
		});

		it('detects nested hidden directories', () => {
			expect(FilePath.isHidden(FilePath.create('folder/.hidden/file.md'))).toBe(true);
			expect(FilePath.isHidden(FilePath.create('normal/.git/config'))).toBe(true);
		});

		it('returns false for normal files', () => {
			expect(FilePath.isHidden(FilePath.create('README.md'))).toBe(false);
			expect(FilePath.isHidden(FilePath.create('notes/daily/2024-01-01.md'))).toBe(false);
		});

		it('returns false for files with "." in name but not at start', () => {
			expect(FilePath.isHidden(FilePath.create('file.with.dots.md'))).toBe(false);
			expect(FilePath.isHidden(FilePath.create('folder/file.md'))).toBe(false);
		});
	});

	describe('getDebugInfo', () => {
		it('provides debug info for ASCII path', () => {
			const path = FilePath.create('README.md');
			const info = FilePath.getDebugInfo(path);

			expect(info).toEqual({
				path: 'README.md',
				isNfc: true,
				isNfd: true, // ASCII is same in both forms
				hasNonAscii: false,
				charLength: 9,
				byteLength: 9, // ASCII is 1 byte per char
			});
		});

		it('provides debug info for Turkish characters (NFC)', () => {
			const turkishPath = "dünya.md";
			const path = FilePath.create(turkishPath);
			const info = FilePath.getDebugInfo(path);

			expect(info).toMatchObject({
				isNfc: true,
				hasNonAscii: true,
				charLength: 8, // d ü n y a . m d
			});
			expect(info.byteLength).toBeGreaterThan(info.charLength); // Multi-byte UTF-8
		});

		it('shows NFD input was normalized to NFC', () => {
			const nfdPath = "dünya.md".normalize('NFD');
			const path = FilePath.create(nfdPath);
			const info = FilePath.getDebugInfo(path);

			expect(info).toMatchObject({
				isNfc: true,
				isNfd: false, // Was normalized from NFD to NFC
			});
		});
	});

	describe('toRaw', () => {
		it('converts FilePath back to string', () => {
			const path = FilePath.create('notes/daily.md');
			const raw = FilePath.toRaw(path);

			expect(raw).toBe('notes/daily.md');
			expect(typeof raw).toBe('string');
		});
	});

	describe('type safety', () => {
		it('FilePath is assignable to string in runtime', () => {
			const path = FilePath.create('file.md');
			const str: string = path; // Should compile and work at runtime
			expect(str).toBe('file.md');
		});

		it('raw string is not assignable to FilePath without create()', () => {
			// This should fail TypeScript compilation (but we can't test that here)
			// const path: FilePath = 'file.md'; // ❌ TypeScript error
			// const path: FilePath = FilePath.create('file.md'); // ✅ Correct
		});
	});
});

describe('unsafeRemotePathReason', () => {
	const DOTS = 'path has a segment of only dots and spaces, like "." or ".."';
	it.each([
		['notes/daily.md'],
		['.obsidian/app.json'],
		['folder/.hidden/file.md'],
		['..dots-in-name..md'],             // ".." inside a name is not a segment
		['notes/back\\slash.md'],           // a backslash in a name is legal in git
		['Merhaba dünya.md'],
	])('accepts %s', (path) => {
		expect(unsafeRemotePathReason(path)).toBeNull();
	});

	it.each([
		['', 'path is empty'],
		['../outside.md', DOTS],
		['notes/../../outside.md', DOTS],
		['notes/./file.md', DOTS],
		['notes/..', DOTS],
		['notes\\..\\..\\outside.md', DOTS],
		['notes/.. /outside.md', DOTS],      // Windows may trim trailing spaces to ".."
		['notes/.../outside.md', DOTS],      // and trailing dots
		['/etc/passwd', 'path is absolute'],
		['\\\\server\\share\\file.md', 'path is absolute'],
		['C:/Users/file.md', 'path starts with a drive letter'],
		['c:file.md', 'path starts with a drive letter'],
		['notes//file.md', 'path has an empty segment'],
		['notes/', 'path has an empty segment'],
		['notes/file\0.md', 'path contains a NUL character'],
	])('rejects %j', (path, reason) => {
		expect(unsafeRemotePathReason(path)).toBe(reason);
	});
});

describe('isUnderAnyPrefix', () => {
	it.each([
		['the prefix itself', '.mytool/.git', ['.mytool/.git'], true],
		['a descendant of the prefix', '.mytool/.git/config', ['.mytool/.git'], true],
		['a sibling sharing the prefix as a string prefix', '.mytool/.gitignore', ['.mytool/.git'], false],
		['an unrelated path', 'notes/a.md', ['.mytool/.git'], false],
		['no prefixes at all', '.mytool/.git/config', [], false],
		// The scan root stands for the hidden-path scan as a whole, which only ever produces
		// hidden paths: ordinary vault files come from Obsidian's index, not from that scan.
		['a hidden path under the scan root', '.obsidian/app.json', ['/'], true],
		['a hidden path nested in an ordinary folder under the scan root', 'notes/.drafts/a.md', ['/'], true],
		['an ordinary path under the scan root', 'notes/a.md', ['/'], false],
	])('%s', (_label, path, prefixes, expected) => {
		expect(isUnderAnyPrefix(path, new Set(prefixes))).toBe(expected);
	});
});

describe('FilePath normalization consistency', () => {
	it('ensures same logical path produces same FilePath regardless of input form', () => {
		const turkishText = "dünya.md";
		const nfcInput = turkishText.normalize('NFC');
		const nfdInput = turkishText.normalize('NFD');

		// Both should normalize to same FilePath
		const pathFromNfc = FilePath.create(nfcInput);
		const pathFromNfd = FilePath.create(nfdInput);

		expect(pathFromNfc).toBe(pathFromNfd);
	});

	it('handles Russian Cyrillic normalization', () => {
		const russianText = "принцип неопределённости.md";
		const nfcInput = russianText.normalize('NFC');
		const nfdInput = russianText.normalize('NFD');

		const pathFromNfc = FilePath.create(nfcInput);
		const pathFromNfd = FilePath.create(nfdInput);

		expect(pathFromNfc).toBe(pathFromNfd);
	});
});
