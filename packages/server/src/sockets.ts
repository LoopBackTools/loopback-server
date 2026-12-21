/**
 * How a Durable Object answers a WebSocket's Close. An endpoint that receives a Close frame must
 * send one back (RFC 6455, section 5.5.1), so each object's `webSocketClose` answers it here. The
 * server's stores and rooms, Messages' boards and Connect's stores all do. It imports nothing.
 */

/**
 * The normal closure code (RFC 6455, section 7.4.1): what a Close is answered with when its own code
 * can't be sent back.
 */
const NORMAL_CLOSURE = 1000;

/**
 * Whether `code` may be set in a Close frame an endpoint sends. RFC 6455, section 7.4.1, reserves
 * 1004, and says 1005, 1006 and 1015 MUST NOT be set by an endpoint: they stand for no code, a
 * connection that dropped, and a failed TLS handshake. Codes below 1000 are not used, and those from
 * 5000 on are not defined. The Workers runtime throws an `InvalidAccessError` for each of these.
 */
const sendable = (code: number): boolean =>
	code >= 1000 && code <= 4999 && code !== 1004 && code !== 1005 && code !== 1006 && code !== 1015;

/**
 * Answers a socket's Close with one of its own (RFC 6455, section 5.5.1): with the client's code
 * where it may be sent back (`sendable`), and with 1000, a normal closure, where it may not, as for a
 * client that closed with no code, which arrives as 1005. A socket already closed is left as it is.
 * Whatever else fails is thrown, for the caller to log.
 *
 * Cloudflare, Workers, WebSockets: "When a hibernatable WebSocket receives a Close frame, reply with
 * `ws.close()` in `webSocketClose()` … This is required even when `web_socket_auto_reply_to_close`
 * is enabled." And: "Do not pass every received close code back to `close()`. An invalid code throws
 * an `InvalidAccessError`".
 */
export const answerClose = (socket: WebSocket, code: number, reason: string): void => {
	if (socket.readyState === WebSocket.READY_STATE_CLOSED) {
		return;
	}

	socket.close(sendable(code) ? code : NORMAL_CLOSURE, reason);
};
