const path = require('path');
const dotenv = require('dotenv');
const { Pool } = require('pg');

dotenv.config({ path: path.join(__dirname, '..', '.env.local') });
dotenv.config();

if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required. Add it to .env.local or the process environment.');
}

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    application_name: 'kavare',
    max: Number(process.env.DB_POOL_MAX || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000
});

pool.on('error', error => console.error('Unexpected PostgreSQL pool error:', error.message));

async function migrate() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                name text PRIMARY KEY,
                applied_at timestamptz NOT NULL DEFAULT now()
            )
        `);
        const migrationDir = path.join(__dirname, '..', 'migrations');
        const fs = require('fs');
        const files = fs.readdirSync(migrationDir).filter(name => /^\d+[-_].+\.sql$/.test(name)).sort();
        for (const name of files) {
            const applied = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
            if (applied.rowCount) continue;
            const sql = fs.readFileSync(path.join(migrationDir, name), 'utf8');
            await client.query(sql);
            await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        }
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

async function withTransaction(work, { isolation = 'READ COMMITTED', readOnly = false } = {}) {
    const levels = new Set(['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);
    if (!levels.has(isolation)) throw new TypeError('Unsupported transaction isolation level.');
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}${readOnly ? ' READ ONLY' : ''}`);
        const result = await work(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

module.exports = { pool, migrate, withTransaction };
