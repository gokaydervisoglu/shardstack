import http from 'node:http';
import mysql from 'mysql2/promise';

const portIndex = process.argv.indexOf('--port');
const port = Number(portIndex !== -1 ? process.argv[portIndex + 1] : (process.env.PORT ?? 3000));
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const pool = mysql.createPool(databaseUrl);

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

const send = (res, status, data) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      const [[row]] = await pool.query('SELECT DATABASE() AS db, @@port AS dbPort, @@version AS version');
      return send(res, 200, { ok: true, shard: process.env.SHARD_INDEX ?? null, db: row.db, version: row.version });
    }
    if (req.method === 'GET' && url.pathname === '/items') {
      const [rows] = await pool.query('SELECT id, slug, title FROM items ORDER BY id ASC');
      return send(res, 200, { items: rows });
    }
    if (req.method === 'POST' && url.pathname === '/items') {
      const { slug, title } = await readJson(req);
      const [result] = await pool.execute('INSERT INTO items (slug, title) VALUES (?, ?)', [slug, title]);
      return send(res, 201, { id: result.insertId, slug, title });
    }
    if (req.method === 'DELETE' && url.pathname === '/items') {
      await pool.query('DELETE FROM items');
      return send(res, 200, { cleared: true });
    }
    return send(res, 404, { error: 'not found' });
  } catch (error) {
    return send(res, 500, { error: error.message });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`listening on http://127.0.0.1:${port}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    server.close();
    await pool.end();
    process.exit(0);
  });
}
