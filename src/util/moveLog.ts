/**
 * Move log: renames recorded by another device, replayed locally so a moved note
 * doesn't turn into a delete plus a fresh add on every device that syncs afterwards.
 */

export const MOVE_LOG_PATH = ".fit-moves.json";

export interface MoveEntry {
	from: string;
	to: string;
}

export function parseMoveLog(text: string): MoveEntry[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const moves: MoveEntry[] = [];
	for (const entry of parsed) {
		if (entry && typeof entry.from === "string" && typeof entry.to === "string") {
			moves.push({ from: entry.from, to: entry.to });
		}
	}
	return moves;
}
