import mysql from 'mysql2/promise';

const conn = await mysql.createConnection(process.env.DATABASE_URL);
await conn.execute(
  'INSERT INTO items (slug, title) VALUES (?, ?) ON DUPLICATE KEY UPDATE title = VALUES(title)',
  ['seeded-welcome', 'Seeded by shardstack'],
);
await conn.end();
console.log('seed complete');
