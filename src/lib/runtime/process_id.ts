/**
 * Process ID validation shared by the `probe_process` implementations and
 * their callers.
 *
 * @module
 */

/** The largest process ID: `pid_t` is a signed 32-bit integer. */
export const PROCESS_ID_MAX = 2_147_483_647;

/**
 * Whether `pid` can name one process: a positive integer within `pid_t` range.
 * 0 and negative numbers name process groups (`kill(0, …)` signals the
 * caller's own group, `kill(-1, …)` every process it may signal).
 */
export const is_process_id = (pid: number): boolean =>
	Number.isInteger(pid) && pid > 0 && pid <= PROCESS_ID_MAX;

/**
 * Refuse a `pid` that can't name one process.
 *
 * @throws RangeError when `is_process_id` is false for it
 */
export const assert_process_id = (pid: number): void => {
	if (!is_process_id(pid)) {
		throw new RangeError(`not a process ID: ${pid} (a positive integer up to ${PROCESS_ID_MAX})`);
	}
};
