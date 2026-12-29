const { pool, migrate } = require('../lib/db');

(async () => {
    try {
        await migrate();
        await pool.query('SELECT 1');
        console.log('PostgreSQL connection verified; pending migrations applied.');
    } catch (error) {
        console.error('Database migration failed:', error.message);
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
})();
