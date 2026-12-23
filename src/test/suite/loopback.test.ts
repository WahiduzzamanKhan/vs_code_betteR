import * as assert from 'assert';
import * as net from 'net';
import { listenLoopback } from '../../loopback';

suite('betteR loopback listener', () => {
    test('listens on 127.0.0.1 and gives the port it got', async () => {
        const server = net.createServer();
        try {
            const port = await listenLoopback(server);
            const address = server.address() as net.AddressInfo;
            assert.strictEqual(address.address, '127.0.0.1');
            assert.strictEqual(address.port, port);
            const socket = net.connect(port, '127.0.0.1');
            await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject));
            socket.destroy();
        } finally {
            server.close();
        }
    });

    test('rejects when the server cannot listen', async () => {
        const server = net.createServer();
        await listenLoopback(server);
        try {
            // Already listening: a second listen fails.
            await assert.rejects(listenLoopback(server));
        } finally {
            server.close();
        }
    });
});
