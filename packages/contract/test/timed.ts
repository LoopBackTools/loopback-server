/**
 * The milliseconds of processor this thread spent on `work`: what the work costs, which the clock says
 * only on a machine with a core to spare. On a busy one it counts the time others had too.
 */
export const timed = (work: () => void) => {
	const start = process.threadCpuUsage();
	work();
	const { user, system } = process.threadCpuUsage(start);

	return (user + system) / 1000;
};
