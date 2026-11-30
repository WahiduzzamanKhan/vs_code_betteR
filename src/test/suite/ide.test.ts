import * as assert from 'assert';
import * as net from 'net';
import { PROTOCOL } from '../../compat';
import { IdeChannel, IdeMessage } from '../../ide';
import { waitFor } from './helpers';

/** Connects to `channel` as its console and collects what it is sent. */
async function fakeConsole(channel: IdeChannel): Promise<{ received: IdeMessage[]; socket: net.Socket }> {
    const received: IdeMessage[] = [];
    const socket = net.connect(channel.port, '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.setEncoding('utf8');
    let pending = '';
    socket.on('data', (chunk: string) => {
        pending += chunk;
        let newline: number;
        while ((newline = pending.indexOf('\n')) >= 0) {
            received.push(JSON.parse(pending.slice(0, newline)));
            pending = pending.slice(newline + 1);
        }
    });
    socket.write(JSON.stringify({ type: 'hello', token: channel.token, protocol: PROTOCOL }) + '\n');
    return { received, socket };
}

suite('betteR IDE channel: requests with a deadline', () => {
    test('a request given up on while no console is attached is never sent', async () => {
        const channel = await IdeChannel.listen();
        try {
            const withdrawn = channel.send({ type: 'comm_rpc', id: 1, method: 'clear' }, Date.now() + 60_000);
            assert.strictEqual(withdrawn.withdraw(), true, 'still queued, so it can be taken back');
            assert.strictEqual(withdrawn.withdraw(), false, 'only once');
            channel.send({ type: 'comm_rpc', id: 2, method: 'list' }, Date.now() + 60_000);
            channel.send({ type: 'comm_rpc', id: 3, method: 'delete' }, Date.now() + 20);
            channel.send({ type: 'execute', code: '1' });
            await new Promise((resolve) => setTimeout(resolve, 100));

            const { received, socket } = await fakeConsole(channel);
            try {
                await waitFor('queued messages', () => received, (r) => r.length >= 2, 5_000);
                // Anything else would have been written before these.
                channel.send({ type: 'comm_rpc', id: 4, method: 'list' }, Date.now() + 60_000);
                await waitFor('the last message', () => received, (r) => r.length >= 3, 5_000);
                assert.deepStrictEqual(
                    received.map((m) => m.id ?? m.type),
                    [2, 'execute', 4],
                    'the withdrawn request and the one past its deadline are dropped',
                );
                const [list, execute] = received;
                assert.ok(typeof list.timeout_ms === 'number' && list.timeout_ms > 0 && list.timeout_ms <= 60_000, `timeout_ms ${String(list.timeout_ms)}`);
                assert.strictEqual(execute.timeout_ms, undefined, 'a message without a deadline has no timeout');
            } finally {
                socket.destroy();
            }
        } finally {
            channel.dispose();
        }
    });

    test('a request already written to the console cannot be withdrawn', async () => {
        const channel = await IdeChannel.listen();
        try {
            const { received, socket } = await fakeConsole(channel);
            try {
                // The console is attached once its hello has been read.
                await waitFor('console attached', () => (channel.send({ type: 'ping' }), received), (r) => r.length > 0, 5_000);
                const sent = channel.send({ type: 'comm_rpc', id: 1, method: 'clear' }, Date.now() + 60_000);
                assert.strictEqual(sent.withdraw(), false);
            } finally {
                socket.destroy();
            }
        } finally {
            channel.dispose();
        }
    });
});
