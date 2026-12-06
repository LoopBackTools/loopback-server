// The clock the test Workers' rooms count a socket's frames by, which a test holds for its own socket alone.

/**
 * The moments tests hold room sockets at (ms since the epoch), by the socket's client, as its room
 * admitted it. A room of the test Worker counts a socket's frames by its moment here, and by the
 * system's clock while the socket isn't held, so a test holds only the socket it opened.
 */
const held = new Map<string, number>();

/** Holds the room socket of `client` at `at` (ms), until the test lets go. */
export const holdRoomSocket = (client: string, at: number): void => {
	held.set(client, at);
};

/** Lets the room socket of `client` be counted by the system's clock again. */
export const releaseRoomSocket = (client: string): void => {
	held.delete(client);
};

/** The moment the room socket of `client` is counted at (ms): its held one, or now. */
export const roomSocketNow = (client: string): number => held.get(client) ?? Date.now();
