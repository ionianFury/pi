/** Most undo steps kept: far more than an editing session reaches, but a bound on memory. */
export const UNDO_STACK_LIMIT = 1000;

/**
 * Generic undo stack of state snapshots.
 *
 * Keeps each snapshot as given: the caller copies whatever it later changes in place, and shares its strings. A deep
 * clone here copied all pasted text on every undo step and could run the process out of memory.
 *
 * Holds at most `UNDO_STACK_LIMIT` snapshots; pushing more drops the oldest. Each snapshot has its own copy of the
 * edited line, so an unbounded stack grew with every word typed into a large prompt.
 */
export class UndoStack<S> {
	private stack: S[] = [];

	/** Push a snapshot, which must not change afterwards, dropping the oldest snapshot when full. */
	push(snapshot: S): void {
		if (this.stack.length >= UNDO_STACK_LIMIT) this.stack.shift();
		this.stack.push(snapshot);
	}

	/** Pop and return the most recent snapshot, or undefined if empty. */
	pop(): S | undefined {
		return this.stack.pop();
	}

	/** Remove all snapshots. */
	clear(): void {
		this.stack.length = 0;
	}

	get length(): number {
		return this.stack.length;
	}
}
