/**
 * A stand-in for the two services in front of a Neon database, so that Neon's
 * own driver can be tested with a local PostgreSQL server:
 * - HTTP: a query, or a list of queries as one transaction, answered with the
 *   values as text (what `neon()` and `drizzle-orm/neon-http` use);
 * - WebSocket: a tunnel to the server (what its `Pool` and
 *   `drizzle-orm/neon-serverless` use).
 *
 * It follows what the driver sends and reads. It is not the service itself.
 */
import { createServer, type IncomingMessage } from 'node:http';
import { connect as connectTcp, type AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';

export interface NeonProxy {
  /** `127.0.0.1:PORT`. */
  address: string;
  close(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<any> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return JSON.parse(Buffer.concat(parts).toString());
}

export async function startNeonProxy(url: string): Promise<NeonProxy> {
  const { Pool } = (await import('pg')).default;
  const pool = new Pool({ connectionString: url, max: 3 });
  const asText = { getTypeParser: () => (value: unknown) => value };

  const server = createServer((request, response) => {
    const answer = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    void (async () => {
      const body = await readBody(request);
      const client = await pool.connect();
      try {
        const run = async ({ query, params }: { query: string; params: unknown[] }) => {
          const result = await client.query({
            text: query,
            values: params,
            rowMode: 'array',
            types: asText,
          } as any);
          const { command, rowCount, rows, fields } = result;
          // The client of Drizzle 1.0 reads the text of the answer, in this order.
          return { fields, command, rowCount, rows };
        };
        if (!body.queries) return answer(200, await run(body));
        const results: unknown[] = [];
        await client.query('begin');
        for (const query of body.queries) results.push(await run(query));
        await client.query('commit');
        return answer(200, { results });
      } catch (error: any) {
        if (body.queries) await client.query('rollback');
        return answer(400, { message: error.message, code: error.code });
      } finally {
        client.release();
      }
    })();
  });

  const { hostname, port } = new URL(url);
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket) => {
    const tcp = connectTcp(Number(port), hostname);
    socket.on('message', (data) => tcp.write(data as Buffer));
    socket.on('close', () => tcp.destroy());
    tcp.on('data', (data) => socket.send(data));
    tcp.on('close', () => socket.close());
    tcp.on('error', () => socket.close());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    address: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      for (const socket of sockets.clients) socket.terminate();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await pool.end();
    },
  };
}
