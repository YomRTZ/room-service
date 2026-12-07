const fs = require('node:fs');
const path = require('node:path');
const pool = require('./database');

async function runMigrations() {
  const directory = path.resolve(__dirname, '../../migration');
  const files = fs.readdirSync(directory).filter((file) => file.endsWith('.sql')).sort();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS room_schema_migrations (
      filename VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  for (const filename of files) {
    const alreadyApplied = await pool.query(
      'SELECT 1 FROM room_schema_migrations WHERE filename = $1',
      [filename]
    );
    if (alreadyApplied.rowCount) continue;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(fs.readFileSync(path.join(directory, filename), 'utf8'));
      await client.query('INSERT INTO room_schema_migrations (filename) VALUES ($1)', [filename]);
      await client.query('COMMIT');
      console.log(`[room-service] Applied migration ${filename}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

module.exports = runMigrations;
