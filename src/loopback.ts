import * as net from 'net';

/**
 * Starts `server` (a net or http server) listening on a free port on
 * 127.0.0.1 and resolves with that port, or rejects if it can't listen.
 */
export function listenLoopback(server: net.Server): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });
}
