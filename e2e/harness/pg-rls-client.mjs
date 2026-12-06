/**
 * PostgreSQL RLS client — a real `pg` connection to a real PostgreSQL server.
 *
 * It applies the host-side RLS policy DDL, inserts rows for two tenants, then
 * sets a tenant guard with `SET LOCAL` and reports which rows the database
 * actually returns. This is the host infrastructure the engine-agnostic
 * packages never embed. It never fakes isolation: if the database is absent or
 * RLS is not enforced, it reports an error rather than a green result.
 *
 * IPC contract
 * ------------
 *   parent -> client : { cmd: 'run' } | { cmd: 'stop' }
 *   client -> parent : { type: 'ready' }
 *                      { type: 'result', data: { table, acme, globex, rlsEnabled } }
 *                      { type: 'error', data: { message } }
 */

const RAW = process.env.PG_RLS_CLIENT_CONFIG;
if (!RAW) {
  process.stderr.write('[pg-rls-client] PG_RLS_CLIENT_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);

function send(message) {
  process.send?.(message);
}

let pg;
try {
  pg = await import('pg');
} catch (err) {
  send({ type: 'error', data: { message: `pg driver unavailable: ${err.message}` } });
  process.exit(3);
}

const Client = pg.Client ?? pg.default?.Client;
if (!Client) {
  send({ type: 'error', data: { message: 'pg driver has no Client export' } });
  process.exit(3);
}

async function run() {
  const client = new Client({ connectionString: cfg.connectionString });
  await client.connect();
  try {
    const table = 'dbstack_rls_probe';
    const role = 'dbstack_rls_reader';
    // Recreate a clean table so repeated runs are deterministic.
    await client.query(`DROP TABLE IF EXISTS ${table}`);
    await client.query(
      `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') ` +
        `THEN CREATE ROLE ${role}; END IF; END $$;`,
    );
    await client.query(`CREATE TABLE ${table} (id serial primary key, tenant_id text not null, value text not null)`);
    await client.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
    // A superuser (the CI connection) always bypasses RLS, FORCE included. The
    // isolation must therefore be measured as a plain, non-owner role — that is
    // the account a real application would connect with. Grant exactly SELECT.
    await client.query(`GRANT SELECT ON ${table} TO ${role}`);
    await client.query(
      `CREATE POLICY ${table}_tenant_isolation ON ${table} FOR ALL ` +
        `USING (tenant_id = current_setting('app.tenant', true)) ` +
        `WITH CHECK (tenant_id = current_setting('app.tenant', true))`,
    );
    // Seed as the superuser owner (RLS does not apply to writes here), then
    // switch to the unprivileged reader for every isolation query.
    await client.query(`INSERT INTO ${table} (tenant_id, value) VALUES ('acme','a1'),('globex','g1'),('acme','a2')`);

    const rls = await client.query(`SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('${table}')`);
    const rlsEnabled = rls.rows[0]?.relrowsecurity === true;

    await client.query(`SET ROLE ${role}`);
    const asTenant = async (tenant) => {
      await client.query('BEGIN');
      try {
        await client.query("SET LOCAL app.tenant = '" + tenant.replaceAll("'", "''") + "'");
        const result = await client.query(`SELECT id, value FROM ${table} ORDER BY id`);
        return result.rows.map((row) => row.value);
      } finally {
        await client.query('ROLLBACK');
      }
    };

    try {
      const acme = await asTenant('acme');
      const globex = await asTenant('globex');
      send({ type: 'result', data: { table, acme, globex, rlsEnabled } });
    } finally {
      await client.query('RESET ROLE');
    }
  } finally {
    await client.end();
  }
}

send({ type: 'ready', data: {} });

process.on('message', async (msg) => {
  if (!msg || !msg.cmd) return;
  if (msg.cmd === 'run') {
    try {
      await run();
    } catch (err) {
      send({ type: 'error', data: { message: err.message } });
    }
  }
  if (msg.cmd === 'stop') process.exit(0);
});
