/**
 * Opens a test database with the driver named in DFE_DRIVER (default: pglite,
 * which needs no server). DFE_PG_URL is the server for the other drivers; use
 * a local test server only, never a URL from an .env file.
 */
import * as orm from 'drizzle-orm';
import { startNeonProxy, type NeonProxy } from './neon-proxy';

export const V1 = 'defineRelations' in orm;
export const DRIVER = process.env.DFE_DRIVER ?? 'pglite';
/** pg-proxy and Neon over HTTP have no interactive transactions. */
export const TRANSACTIONS = !['pg-proxy', 'neon-http'].includes(DRIVER);
const URL = process.env.DFE_PG_URL ?? '';

export interface Connection {
  db: any;
  /** Every statement the driver was given, with its parameters. */
  sent: { sql: string; params: unknown[] }[];
  /** Runs SQL outside Drizzle and returns the rows of the last statement. */
  raw(sql: string): Promise<any[]>;
  close(): Promise<unknown>;
}

export const sentText = (sent: Connection['sent']): string =>
  sent
    .map(
      ({ sql, params }) =>
        sql +
        JSON.stringify(params, (_, value) => (typeof value === 'bigint' ? `${value}` : value)),
    )
    .join('\n');

/** One for all connections, because the driver keeps the address in a global setting. */
let proxy: Promise<NeonProxy> | undefined;
let proxyUsers = 0;

const lastRows = (result: any): any[] =>
  (Array.isArray(result) ? result[result.length - 1] : result).rows;

export async function connect(config: Record<string, unknown> = {}): Promise<Connection> {
  const sent: Connection['sent'] = [];
  const options: any = {
    ...config,
    logger: { logQuery: (sql: string, params: unknown[]) => sent.push({ sql, params }) },
  };
  if (DRIVER === 'pglite') {
    const { PGlite } = await import('@electric-sql/pglite');
    const { drizzle } = await import('drizzle-orm/pglite');
    const client = new PGlite();
    return {
      db: drizzle({ client, ...options }),
      sent,
      raw: async (sql) => lastRows(await client.exec(sql)),
      close: () => client.close(),
    };
  }
  if (DRIVER === 'postgres-js') {
    const postgres = (await import('postgres')).default;
    const { drizzle } = await import('drizzle-orm/postgres-js');
    const client = postgres(URL, { max: 3, onnotice() {} });
    const side = postgres(URL, { max: 1, onnotice() {} });
    return {
      db: drizzle({ client, ...options } as any),
      sent,
      raw: async (sql) => {
        const result: any = await side.unsafe(sql);
        return Array.isArray(result[result.length - 1]) ? result[result.length - 1] : result;
      },
      close: () => Promise.all([client.end(), side.end()]),
    };
  }
  const { Pool } = (await import('pg')).default;
  const client = new Pool({ connectionString: URL, max: 3 });
  const raw = async (sql: string) => lastRows(await client.query(sql));
  if (DRIVER === 'pg') {
    const { drizzle } = await import('drizzle-orm/node-postgres');
    return { db: drizzle({ client, ...options }), sent, raw, close: () => client.end() };
  }
  if (DRIVER === 'pg-proxy') {
    const { drizzle } = await import('drizzle-orm/pg-proxy');
    // In 1.0 the caller names the codecs of the driver behind the proxy, and
    // they expect values as text, as Drizzle's own pg driver asks for them.
    // Without this a plain bigint column is returned as a string as well.
    const load = (path: string) => import(/* @vite-ignore */ `drizzle-orm-v1/${path}`);
    const codecs = V1 ? { codecs: (await load('node-postgres/codecs')).nodePgCodecs } : {};
    const { types } = (await import('pg')).default;
    const asText = V1 && {
      types: {
        getTypeParser: (await load('pg-core/codecs')).pgRawTextTypeParser(types.getTypeParser),
      },
    };
    const callback = async (text: string, values: unknown[], method: string) => {
      const rowMode = method === 'all' ? { rowMode: 'array', ...asText } : {};
      const result = await client.query({ text, values, ...rowMode } as any);
      return { rows: result.rows };
    };
    const db = drizzle(callback, { ...options, ...codecs });
    return { db, sent, raw, close: () => client.end() };
  }
  if (DRIVER === 'neon-http' || DRIVER === 'neon-serverless') {
    const { neon, neonConfig, Pool: NeonPool } = await import('@neondatabase/serverless');
    const { WebSocket } = await import('ws');
    // Node.js 20 has no WebSocket of its own.
    neonConfig.webSocketConstructor = WebSocket;
    // A Neon address is used directly, any other server through a local proxy.
    const isNeon = new globalThis.URL(URL).hostname.endsWith('.neon.tech');
    if (!isNeon) {
      proxyUsers += 1;
      const { address } = await (proxy ??= startNeonProxy(URL));
      neonConfig.fetchEndpoint = `http://${address}/sql`;
      neonConfig.wsProxy = () => address;
      neonConfig.useSecureWebSocket = false;
      // It sends the password before the server asks, which only Neon accepts.
      neonConfig.pipelineConnect = false;
    }
    const pool = new NeonPool({ connectionString: URL, max: 3 });
    const db =
      DRIVER === 'neon-http'
        ? (await import('drizzle-orm/neon-http')).drizzle({ client: neon(URL), ...options } as any)
        : (await import('drizzle-orm/neon-serverless')).drizzle({ client: pool, ...options });
    return {
      db,
      sent,
      raw,
      close: async () => {
        await Promise.all([pool.end(), client.end()]);
        if (isNeon || --proxyUsers > 0) return;
        const last = proxy;
        proxy = undefined;
        await (await last)?.close();
      },
    };
  }
  if (DRIVER === 'drizzle-postgres') {
    // Drizzle's own driver, new in 1.0.
    const name = 'drizzle-orm/postgres';
    const { drizzle } = await import(/* @vite-ignore */ name.replace('orm', 'orm-v1'));
    const db = drizzle({ connection: URL, ...options });
    return {
      db,
      sent,
      raw,
      close: async () => {
        await client.end();
        await (db.$client.close?.() ?? db.$client.end?.());
      },
    };
  }
  throw new Error(`Unknown DFE_DRIVER "${DRIVER}"`);
}
