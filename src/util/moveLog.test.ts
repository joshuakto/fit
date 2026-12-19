import { describe, it, expect } from 'vitest';
import { parseMoveLog } from './moveLog';

describe('parseMoveLog', () => {
	it('reads from/to pairs', () => {
		expect(parseMoveLog('[{"from":"a.md","to":"notes/a.md"}]')).toEqual([{ from: 'a.md', to: 'notes/a.md' }]);
	});

	it('skips malformed entries', () => {
		expect(parseMoveLog('[{"from":"a.md"},{"from":"b.md","to":"c.md"},null]')).toEqual([{ from: 'b.md', to: 'c.md' }]);
	});

	it('returns nothing for invalid JSON or non-arrays', () => {
		expect(parseMoveLog('not json')).toEqual([]);
		expect(parseMoveLog('{"from":"a.md","to":"b.md"}')).toEqual([]);
	});
});
