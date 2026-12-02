# Backend file templates

The file templates for scaffold-app's Phase 3 (`server/`). Each `####` heading is a file path relative to the project root; a heading marked "only if" is written only when that module is enabled. Write each file as given, filling in the `{placeholders}`.

#### `server/package.json`
```json
{
  "name": "{project-name}-server",
  "private": true,
  "type": "module",
  "dependencies": {
    "bcrypt": "^5.1.1",
    "connect-pg-simple": "^10.0.0",
    "cookie-parser": "^1.4.7",
    "cors": "^2.8.5",
    "dotenv": "^16.4.7",
    "express": "^5.1.0",
    "express-session": "^1.18.1",
    "knex": "^3.1.0",
    "passport": "^0.7.0",
    "passport-local": "^1.0.0",
    "pg": "^8.13.3"
  },
  "devDependencies": {}
}
```

If **billing** module is enabled, add `"stripe": "^18"` to dependencies.
If **tests** module is enabled, add `"vitest": "^4"` to devDependencies and `"test": "vitest run"` to scripts.

#### `server/knexfile.js`
```javascript
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '.env') });

export default {
  development: {
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: parseInt(process.env.DB_PORT || '{db-port}', 10),
      database: process.env.DB_NAME || '{project-name}',
      user: process.env.DB_USER || '{project-name}',
      password: process.env.DB_PASSWORD || '{project-name}_dev',
    },
    migrations: { directory: './db/migrations' },
    pool: { min: 2, max: 10 },
  },
  production: {
    client: 'pg',
    connection: {
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
    },
    migrations: { directory: './db/migrations' },
    pool: { min: 2, max: 10 },
  },
};
```

#### `server/src/db.js`
```javascript
import knex from 'knex';
import config from '../knexfile.js';

const env = process.env.NODE_ENV || 'development';
const db = knex(config[env]);

db.raw('SELECT 1')
  .then(() => console.log('[DB] Connected'))
  .catch((err) => console.error(`[DB] Connection failed: ${err.message}`));

export default db;
```

#### `server/src/lib/logger.js`
```javascript
const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const currentLevel = LOG_LEVELS[process.env.LOG_LEVEL] ?? LOG_LEVELS.info;

function formatEntry(level, context, msg, data) {
  const entry = { level, context, msg, ...data, ts: new Date().toISOString() };
  return JSON.stringify(entry);
}

export function createLogger(context) {
  return {
    debug: (msg, data) => currentLevel <= 0 && console.log(formatEntry('debug', context, msg, data)),
    info: (msg, data) => currentLevel <= 1 && console.log(formatEntry('info', context, msg, data)),
    warn: (msg, data) => currentLevel <= 2 && console.warn(formatEntry('warn', context, msg, data)),
    error: (msg, data) => currentLevel <= 3 && console.error(formatEntry('error', context, msg, data)),
  };
}
```

#### `server/src/middleware/asyncHandler.js`
```javascript
/**
 * Wraps an async route handler so rejected promises are forwarded
 * to Express's error middleware instead of crashing the process.
 */
export const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((err) => {
    console.error(`[ASYNC] Unhandled error in ${req.method} ${req.originalUrl}: ${err.message}`);
    next(err);
  });
```

#### `server/src/lib/passport.js`

Passport configuration. Defines the local strategy (email + password) and the user serialize/deserialize hooks. Imported once from `server.js`.

```javascript
import passport from 'passport';
import { Strategy as LocalStrategy } from 'passport-local';
import bcrypt from 'bcrypt';
import db from '../db.js';

passport.use(new LocalStrategy(
  { usernameField: 'email', passwordField: 'password' },
  async (email, password, done) => {
    try {
      const normalizedEmail = String(email || '').trim().toLowerCase();
      const user = await db('users').where({ email: normalizedEmail }).first();
      if (!user) {
        return done(null, false, { message: 'Invalid email or password' });
      }
      const ok = await bcrypt.compare(password, user.password_hash);
      if (!ok) {
        return done(null, false, { message: 'Invalid email or password' });
      }
      return done(null, { id: user.id, email: user.email, name: user.name });
    } catch (err) {
      return done(err);
    }
  }
));

// Only the user id is persisted in the session cookie; the rest is hydrated per-request.
passport.serializeUser((user, done) => done(null, user.id));

passport.deserializeUser(async (id, done) => {
  try {
    const user = await db('users')
      .select('id', 'email', 'name', 'default_workspace_id')
      .where({ id })
      .first();
    if (!user) return done(null, false);
    done(null, user);
  } catch (err) {
    done(err);
  }
});

export default passport;
```

#### `server/src/middleware/auth.js`

Auth middleware. Pattern:
- Use `req.isAuthenticated()` (added by `passport.session()`) — true iff a valid session cookie deserialized to a real user.
- `req.user` is the deserialized user (set by `deserializeUser` above). Mirror its `id` to `req.userId` so existing route code keeps working.
- Resolve workspace: check `X-Workspace-Id` header override, then fall back to `user.default_workspace_id`.

```javascript
import db from '../db.js';

export async function requireAuth(req, res, next) {
  try {
    if (!req.isAuthenticated || !req.isAuthenticated()) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const user = req.user;
    req.userId = user.id;

    // Resolve active workspace (if workspaces module enabled)
    const workspaceOverride = req.headers['x-workspace-id'];
    if (workspaceOverride) {
      const overrideId = parseInt(workspaceOverride, 10);
      if (isNaN(overrideId)) {
        return res.status(400).json({ error: 'Invalid X-Workspace-Id header' });
      }
      const membership = await db('workspace_memberships')
        .where({ workspace_id: overrideId, user_id: user.id })
        .first();
      if (!membership) {
        return res.status(403).json({ error: 'You are not a member of the requested workspace' });
      }
      req.workspaceId = overrideId;
    }

    if (!req.workspaceId && user.default_workspace_id) {
      const defaultMembership = await db('workspace_memberships')
        .where({ workspace_id: user.default_workspace_id, user_id: user.id })
        .first();
      if (defaultMembership) {
        req.workspaceId = user.default_workspace_id;
      }
    }

    next();
  } catch (err) {
    console.error(`[AUTH] Auth check failed: ${err.message}`);
    return res.status(401).json({ error: 'Authentication required' });
  }
}
```

**IMPORTANT**: If the workspaces module is DISABLED, remove the workspace resolution block (the `X-Workspace-Id` header check and `default_workspace_id` fallback). Only set `req.userId`.

#### `server/src/routes/auth.js`

Auth routes. Pattern:
- `POST /register` — Validate `{ email, password, name? }`, hash password with bcrypt (12 rounds), insert user, auto-create default workspace (if workspaces enabled), auto-accept pending invites (if workspaces enabled), then call `req.login(user, cb)` so the response sets the session cookie. Return `{ user }`.
- `POST /login` — Run `passport.authenticate('local')` as middleware. On success Passport sets up the session; the handler returns `{ user }` from `req.user`. On failure return `401`.
- `GET /me` — If `req.isAuthenticated()`, return `{ user: req.user }`; else return `{ user: null }` (do NOT 401 — this endpoint is the auth probe).
- `PUT /profile` — Requires auth. Update `name` and/or `default_workspace_id` (with membership check). Return `{ user }`.
- `POST /logout` — Call `req.logout(cb)` then `req.session.destroy(cb)` then `res.clearCookie(SESSION_COOKIE_NAME)`. Return `{ message: 'Logged out' }`.

Validation rules:
- Email: trim + lowercase + RFC-ish regex check.
- Password: minimum 8 chars on register. No max.
- Reject duplicate email registration with 409.

User creation in POST /register:
```javascript
import bcrypt from 'bcrypt';

const password_hash = await bcrypt.hash(password, 12);
const [newUser] = await db('users')
  .insert({
    email: email.trim().toLowerCase(),
    name: (name || email.split('@')[0] || 'User').trim(),
    password_hash,
  })
  .returning(['id', 'email', 'name']);
```

If workspaces enabled, auto-create a default workspace in a transaction (same pattern as before):
```javascript
await db.transaction(async (trx) => {
  const [ws] = await trx('workspaces')
    .insert({ name: `${newUser.name}'s Workspace`, slug: `ws-${newUser.id}`, plan: 'free' })
    .returning('*');
  await trx('workspace_memberships').insert({
    workspace_id: ws.id, user_id: newUser.id, role: 'admin',
  });
  await trx('users').where({ id: newUser.id }).update({ default_workspace_id: ws.id });
});
```

After registration, log the user in immediately so they don't have to type the password again:
```javascript
req.login({ id: newUser.id, email: newUser.email, name: newUser.name }, (err) => {
  if (err) return next(err);
  res.json({ user: newUser });
});
```

Login route shape (Passport handles the session work):
```javascript
import passport from '../lib/passport.js';

router.post('/login', (req, res, next) => {
  passport.authenticate('local', (err, user, info) => {
    if (err) return next(err);
    if (!user) return res.status(401).json({ error: info?.message || 'Invalid credentials' });
    req.login(user, (loginErr) => {
      if (loginErr) return next(loginErr);
      res.json({ user });
    });
  })(req, res, next);
});
```

#### `server/src/routes/workspaces.js` (only if workspaces module enabled)

Full workspace CRUD + member management. Include:
- `generateUniqueSlug(name)` — slug generator with dedup
- `resolveWorkspace` middleware — validates workspace ID param + membership
- `requireAdmin` middleware — checks role === 'admin'
- `GET /` — List user's workspaces with role + is_default flag
- `POST /` — Create workspace, creator becomes admin
- `GET /:id` — Get workspace details (members only)
- `PUT /:id` — Update name/settings (admin only, protect `free_for_life` key)
- `DELETE /:id` — Delete workspace (admin only, block if has data)
- `GET /:id/members` — List members + pending invites
- `POST /:id/invite` — Invite by email (admin only). If user exists, add directly. If not, create pending invite.
- `DELETE /:id/invites/:inviteId` — Cancel pending invite (admin only)
- `DELETE /:id/members/:userId` — Remove member (admin only, block removing last admin)

Follow the exact patterns from the reference implementation: always qualify column names in JOINs, use transactions for multi-table mutations, validate inputs.

#### `server/src/services/auditLog.js` (only if audit module enabled)

```javascript
import { createLogger } from '../lib/logger.js';
const log = createLogger('AUDIT');

export async function logAuditEvent(trxOrDb, { user_id, action, details = {} }) {
  await trxOrDb('audit_entries').insert({
    user_id,
    action,
    details: typeof details === 'string' ? details : JSON.stringify(details),
  });
  log.info(`${action}`, { user_id, ...details });
}
```

#### `server/src/server.js`

Express entry point. Pattern:
- Load dotenv from `server/.env` using absolute path resolution
- DB connection check on startup
- CORS (dev only) — must set `credentials: true` so the browser sends/accepts the session cookie
- If billing: register Stripe webhook with `express.raw()` BEFORE `express.json()` (the raw body is required for signature verification)
- `express.json()` + `cookieParser()`
- `express-session` with `connect-pg-simple` store, then `passport.initialize()` + `passport.session()` — order matters
- Mount routes: `/api/auth` (no auth), all others with `requireAuth`
- Health check at `/api/health`
- Error handler with structured error response (dev shows message, prod shows generic)
- If `NODE_ENV === 'production'`, set `app.set('trust proxy', 1)` so secure cookies work behind a TLS terminator

Session middleware skeleton:
```javascript
import session from 'express-session';
import pgSimple from 'connect-pg-simple';
import passport from './lib/passport.js';

const PgStore = pgSimple(session);

app.use(session({
  store: new PgStore({
    conObject: {
      host: process.env.DB_HOST,
      port: parseInt(process.env.DB_PORT, 10),
      database: process.env.DB_NAME,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
    },
    tableName: 'session',          // matches the migration below
    createTableIfMissing: false,   // we manage the schema via Knex
    pruneSessionInterval: 60 * 15, // 15 min
  }),
  name: process.env.SESSION_COOKIE_NAME || 'sid',
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 1000 * 60 * 60 * 24 * 30, // 30 days
  },
}));

app.use(passport.initialize());
app.use(passport.session());
```

**IMPORTANT**: `SESSION_SECRET` must be set in production. Refuse to start if `process.env.SESSION_SECRET` is missing and `NODE_ENV === 'production'`.

#### Database Migrations

Generate migrations with timestamps. Always include these core tables:

**001_create_users.js**
```javascript
export function up(knex) {
  return knex.schema.createTable('users', (t) => {
    t.increments('id').primary();
    t.string('email').notNullable().unique(); // stored lowercase
    t.string('password_hash').notNullable(); // bcrypt hash, 12 rounds
    t.string('name').notNullable();
    t.integer('default_workspace_id').nullable(); // FK added after workspaces table exists
    t.timestamp('created_at').defaultTo(knex.fn.now());
    t.timestamp('updated_at').defaultTo(knex.fn.now());
  });
}
```

**Session storage migration (always required — `connect-pg-simple` reads/writes here):**

**000_create_session.js** (run before users so the session store is ready on first request)
```javascript
export function up(knex) {
  // Schema is fixed by connect-pg-simple — do not change column names/types.
  return knex.raw(`
    CREATE TABLE IF NOT EXISTS "session" (
      "sid" varchar NOT NULL COLLATE "default",
      "sess" json NOT NULL,
      "expire" timestamp(6) NOT NULL,
      CONSTRAINT "session_pkey" PRIMARY KEY ("sid") NOT DEFERRABLE INITIALLY IMMEDIATE
    );
    CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire");
  `);
}

export function down(knex) {
  return knex.raw('DROP TABLE IF EXISTS "session"');
}
```

**If workspaces enabled:**

**002_create_workspaces.js**
```javascript
export function up(knex) {
  return knex.schema.createTable('workspaces', (t) => {
    t.increments('id').primary();
    t.string('name').notNullable();
    t.string('slug').notNullable().unique();
    t.string('plan').notNullable().defaultTo('free');
    t.jsonb('settings').defaultTo('{}');
    t.timestamp('created_at').defaultTo(knex.fn.now());
    t.timestamp('updated_at').defaultTo(knex.fn.now());
  });
}
```

**003_create_workspace_memberships.js**
```javascript
export function up(knex) {
  return knex.schema.createTable('workspace_memberships', (t) => {
    t.increments('id').primary();
    t.integer('workspace_id').notNullable().references('id').inTable('workspaces').onDelete('CASCADE');
    t.integer('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    t.string('role').notNullable().defaultTo('member');
    t.integer('invited_by').nullable().references('id').inTable('users');
    t.timestamp('invited_at').nullable();
    t.timestamp('joined_at').defaultTo(knex.fn.now());
    t.timestamp('created_at').defaultTo(knex.fn.now());
    t.timestamp('updated_at').defaultTo(knex.fn.now());
    t.unique(['workspace_id', 'user_id']);
    t.index('user_id');
  });
}
```

**004_add_workspace_fk_to_users.js**
```javascript
export function up(knex) {
  return knex.schema.alterTable('users', (t) => {
    t.foreign('default_workspace_id').references('id').inTable('workspaces').onDelete('SET NULL');
  });
}
```

**005_create_workspace_invites.js**
```javascript
export function up(knex) {
  return knex.schema
    .createTable('workspace_invites', (t) => {
      t.increments('id').primary();
      t.integer('workspace_id').notNullable().references('id').inTable('workspaces').onDelete('CASCADE');
      t.string('email').notNullable();
      t.string('role').notNullable().defaultTo('member');
      t.integer('invited_by').notNullable().references('id').inTable('users');
      t.string('token').notNullable().unique();
      t.string('status').notNullable().defaultTo('pending');
      t.integer('accepted_by_user_id').references('id').inTable('users');
      t.timestamps(true, true);
    })
    .then(() => knex.raw(`
      CREATE UNIQUE INDEX workspace_invites_pending_unique
      ON workspace_invites (workspace_id, email)
      WHERE status = 'pending'
    `))
    .then(() => knex.raw(
      `CREATE INDEX workspace_invites_email_idx ON workspace_invites (email) WHERE status = 'pending'`
    ));
}
```

**If billing enabled, add to workspaces migration or as separate migration:**
```javascript
// Additional columns on workspaces
t.string('stripe_customer_id').nullable().unique();
t.string('stripe_subscription_id').nullable();
t.string('subscription_status').nullable();
t.timestamp('current_period_end').nullable();
t.integer('credits_balance').notNullable().defaultTo(0);
t.integer('credits_plan_allowance').notNullable().defaultTo(0);
t.string('billing_email').nullable();
```

**If audit enabled:**

**006_create_audit_entries.js**
```javascript
export function up(knex) {
  return knex.schema.createTable('audit_entries', (t) => {
    t.increments('id').primary();
    t.integer('user_id').references('id').inTable('users');
    t.string('action').notNullable();
    t.jsonb('details').defaultTo('{}');
    t.timestamp('created_at').defaultTo(knex.fn.now());
    t.index('user_id');
    t.index('created_at');
  });
}
```
