/**
 * Port and process probes for the tests that spawn real child processes.
 *
 * @module
 */

import { createServer } from 'node:net';

/** A loopback port nothing listens on — bound once to learn it, then released. */
export const free_port = async (): Promise<number> => {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as { port: number };
	await new Promise((resolve) => server.close(resolve));
	return port;
};

/** Whether `pid` names a running process (signal 0 probes without signalling). */
export const is_process_running = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
