import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from 'xrpl';
import { answersPing, type ConnectionCheck, retireClient, XrplLedger } from '../src/chains/xrpl/ledger.js';
import { XRPL } from '../src/chains/xrpl/profile.js';

// XrplLedger connects to its profile's node; here that is the local stand-in below.
const against = (url: string, check?: ConnectionCheck): XrplLedger => new XrplLedger({ ...XRPL, ws: url }, undefined, check);

/**
 * A local rippled stand-in: answers server_info, counts connections and the
 * commands it was sent, and can leave a client's socket CLOSING — it sends a
 * close frame (1001, not xrpl.js's intentional 4000) and stops reading, so the
 * client's close never completes until the test lets it. A muted socket stays
 * open and reads, but answers nothing: a connection the node dropped while the
 * client's machine slept.
 */
async function fakeRippled() {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const sockets: WebSocket[] = [];
  const muted = new Set<WebSocket>();
  const commands: string[] = [];
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.on('message', (data) => {
      const { id, command } = JSON.parse(data.toString()) as { id: number; command: string };
      commands.push(command);
      if (muted.has(ws)) return;
      ws.send(JSON.stringify({ id, type: 'response', status: 'success', result: { info: { build_version: '2.3.0', network_id: 1 } } }));
    });
  });
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  return {
    url,
    commands: () => [...commands],
    /** The client's last socket stays open and answers nothing from now on. */
    mute: () => void muted.add(sockets[sockets.length - 1]),
    connections: () => sockets.length,
    open: () => sockets.filter((ws) => ws.readyState === ws.OPEN).length,
    dropAll: () => sockets.forEach((ws) => ws.terminate()),
    leaveClosing(): () => void {
      const ws = sockets[sockets.length - 1];
      const raw = (ws as unknown as { _socket: import('node:net').Socket })._socket;
      ws.close(1001);
      raw.pause();
      return () => raw.destroy();
    },
    /** Stops reading the client's last socket, so a close the client starts stays CLOSING until resumed. */
    stall(): () => void {
      const ws = sockets[sockets.length - 1];
      const raw = (ws as unknown as { _socket: import('node:net').Socket })._socket;
      raw.pause();
      return () => raw.resume();
    },
    close: () => new Promise<void>((resolve) => wss.close(() => resolve())),
  };
}

async function untilClosing(client: Client): Promise<void> {
  for (let i = 0; i < 100 && client.connection.state !== 2; i++) await new Promise((r) => setTimeout(r, 10));
  expect(client.connection.state).toBe(2); // WebSocket.CLOSING
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('retiring a client whose socket is CLOSING', () => {
  let server: Awaited<ReturnType<typeof fakeRippled>>;
  const clients: Client[] = [];

  afterEach(async () => {
    for (const c of clients) await c.disconnect().catch(() => undefined);
    clients.length = 0;
    await server.close();
  });

  it('a plain disconnect() lets the discarded client reconnect — the leak', async () => {
    server = await fakeRippled();
    const client = new Client(server.url);
    clients.push(client);
    await client.connect();
    const finishClose = server.leaveClosing();
    await untilClosing(client);

    const disconnected = client.disconnect();
    finishClose();
    await disconnected;
    await wait(600);
    expect(server.connections()).toBe(2);
  });

  it('retireClient() does not wait for the close forever and keeps the client down', async () => {
    server = await fakeRippled();
    const client = new Client(server.url);
    clients.push(client);
    await client.connect();
    const finishClose = server.leaveClosing();
    await untilClosing(client);

    const started = Date.now();
    await retireClient(client, 200);
    expect(Date.now() - started).toBeLessThan(1000);

    finishClose(); // the close arrives after the bounded wait, with code 1001
    await wait(600);
    expect(server.connections()).toBe(1);
    expect(client.isConnected()).toBe(false);
  });

  it('retireClient() also stops a reconnect xrpl.js is already in the middle of', async () => {
    server = await fakeRippled();
    const client = new Client(server.url);
    clients.push(client);
    await client.connect();
    const resume = server.stall();

    // What a failed heartbeat does: reconnect() closes with 4000, waits for the close, then connects the same
    // client again. The close comes back as 4000, so no 'reconnecting' is announced on this path.
    const inFlight = client.connection.reconnect().catch(() => undefined);
    await untilClosing(client);
    await retireClient(client, 200);
    resume();
    await inFlight;
    await wait(600);
    expect(client.isConnected()).toBe(false);
    expect(server.open()).toBe(0);
  });
});

describe('XrplLedger.connect()', () => {
  let server: Awaited<ReturnType<typeof fakeRippled>>;

  afterEach(async () => {
    await server.close();
  });

  it('shares a connection that is still being opened instead of aborting it', async () => {
    server = await fakeRippled();
    const ledger = against(server.url);
    const [a, b] = await Promise.all([ledger.connect(), ledger.connect()]);
    expect(a).toBe(b);
    expect(a.isConnected()).toBe(true);
    expect(server.connections()).toBe(1);
    await ledger.close();
  });

  it('replaces a client that reads as connected but answers nothing after sitting unused', async () => {
    server = await fakeRippled();
    let now = 0;
    const ledger = against(server.url, { idleMs: 60_000, answerMs: 200, now: () => now });
    const first = await ledger.connect();
    server.mute();
    now += 61_000;

    const second = await ledger.connect();
    expect(first.isConnected()).toBe(false);
    expect(second).not.toBe(first);
    expect(second.isConnected()).toBe(true);
    await expect(second.request({ command: 'server_info' })).resolves.toBeDefined();
    expect(server.connections()).toBe(2);
    await ledger.close();
  });

  it('keeps a client that answers the check after sitting unused', async () => {
    server = await fakeRippled();
    let now = 0;
    const ledger = against(server.url, { idleMs: 60_000, answerMs: 1_000, now: () => now });
    const first = await ledger.connect();
    const sent = server.commands().length; // xrpl.js asks for server_info on connect
    now += 61_000;

    expect(await ledger.connect()).toBe(first);
    expect(server.commands().slice(sent)).toEqual(['ping']);
    expect(server.connections()).toBe(1);
    await ledger.close();
  });

  it('hands out a client in use without a check', async () => {
    server = await fakeRippled();
    let now = 0;
    const ledger = against(server.url, { idleMs: 60_000, answerMs: 1_000, now: () => now });
    const first = await ledger.connect();
    const sent = server.commands().length; // xrpl.js asks for server_info on connect
    // Each hand-out counts as use: three minutes in steps of 50 seconds never sit a minute unused.
    for (let i = 0; i < 4; i++) {
      now += 50_000;
      expect(await ledger.connect()).toBe(first);
    }

    expect(server.commands().slice(sent)).toEqual([]);
    await ledger.close();
  });

  it('answersPing() gives up on a ping that is not answered in time', async () => {
    server = await fakeRippled();
    const client = new Client(server.url);
    await client.connect();
    expect(await answersPing(client, 1_000)).toBe(true);
    server.mute();

    const started = Date.now();
    expect(await answersPing(client, 200)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
    await retireClient(client, 200);
  });

  it('replaces a client whose connection went away', async () => {
    server = await fakeRippled();
    const ledger = against(server.url);
    const first = await ledger.connect();
    server.dropAll();
    for (let i = 0; i < 100 && first.isConnected(); i++) await wait(10);
    const second = await ledger.connect();
    expect(second).not.toBe(first);
    expect(second.isConnected()).toBe(true);
    await wait(600);
    expect(server.open()).toBe(1);
    await ledger.close();
  });
});
