---
name: scaffold-app
description: Scaffold a production-ready full-stack web app with auth (Passport.js local strategy), workspaces, profile, optional billing (Stripe), optional audit log, optional landing page. Vue 3 + Vite + Tailwind CSS 4 + shadcn-vue + Pinia frontend, Node.js + Express 5 + Passport + Knex + PostgreSQL backend. Use when the user says "scaffold app", "new app", "init app", "scaffold-app", "create app", "bootstrap app", "stand up an app", "start a new project", "new web app", or when starting a new full-stack web application from scratch.
version: 0.1.0
---

# Scaffold App — Full-Stack Web App Skeleton

You are scaffolding a production-ready full-stack web application. This generates a complete, working app with auth, workspaces, profile, and optional billing/audit/landing page — ready to `npm run dev` immediately. The generated code follows battle-tested patterns from production apps.

## Stack (Non-Negotiable)

- **Frontend**: Vue 3 (Composition API, `<script setup>`) + Vite + Tailwind CSS 4 + shadcn-vue (Reka UI) + Pinia + Vue Router
- **Backend**: Node.js + Express 5 + Knex query builder
- **Database**: PostgreSQL 17 (Docker) — **default and only supported DB**
- **Auth**: Passport.js with `passport-local` strategy (email + bcrypt password) backed by `express-session` + `connect-pg-simple` (sessions stored in Postgres)
- **Billing** (optional): Stripe checkout/portal/webhooks
- **Icons**: Lucide Vue Next
- **Fonts**: Inter (variable) + JetBrains Mono (variable) via @fontsource
- **Dev**: nodemon + concurrently

## Protocol

### Phase 1: Gather Requirements

Ask the user exactly 4 questions. Do NOT proceed until all are answered:

1. **Project name** — Used for package.json name, DB name, Docker container, directory name. Must be lowercase, alphanumeric + hyphens. Example: `acme`, `invoice-tracker`, `fleet-mgr`

2. **Which optional modules?** Present as a checklist:
   - Workspaces (multi-tenant orgs with roles + invites) — default ON
   - Billing (Stripe checkout, portal, webhooks, credit system) — default OFF
   - Audit Log (append-only event trail on all mutations) — default ON
   - Landing Page (public marketing page with hero + features + CTA) — default OFF
   - Tests (Vitest scaffolding with example tests) — default ON

3. **Ports** — Default: server 3000, client 5173, DB 5433. Press enter to accept defaults, or specify overrides.

4. **Target directory** — Default: `./{project-name}`. Can be absolute or relative path.

### Phase 2: Scaffold Root Config

Create the target directory and generate these root files:

#### `package.json`
```json
{
  "name": "{project-name}",
  "private": true,
  "scripts": {
    "dev": "concurrently \"npm run dev:server\" \"npm run dev:client\"",
    "dev:server": "nodemon",
    "dev:client": "cd client && npm run dev",
    "db:up": "docker compose up -d",
    "db:down": "docker compose down",
    "db:migrate": "cd server && npx knex migrate:latest",
    "db:rollback": "cd server && npx knex migrate:rollback",
    "db:reset": "cd server && npx knex migrate:rollback --all && npx knex migrate:latest",
    "setup": "npm run db:up && sleep 2 && npm run db:migrate"
  },
  "devDependencies": {
    "concurrently": "^9.1.2",
    "nodemon": "^3.1.14"
  }
}
```

#### `nodemon.json`
```json
{
  "watch": ["server/src"],
  "ext": "js,json",
  "ignore": ["node_modules"],
  "exec": "node server/src/server.js"
}
```

#### `docker-compose.yml`
```yaml
services:
  db:
    image: postgres:17
    restart: unless-stopped
    ports:
      - "{db-port}:5432"
    environment:
      POSTGRES_USER: {project-name}
      POSTGRES_PASSWORD: {project-name}_dev
      POSTGRES_DB: {project-name}
    volumes:
      - pgdata:/var/lib/postgresql/data

volumes:
  pgdata:
```

#### `.gitignore`
```
node_modules/
dist/
.env
.env.*
!.env.example
.DS_Store
*.log
coverage/
```

#### `.env.example` (in `server/`)
```bash
# Database (PostgreSQL — default and only supported DB)
DB_HOST=127.0.0.1
DB_PORT={db-port}
DB_NAME={project-name}
DB_USER={project-name}
DB_PASSWORD={project-name}_dev  # local dev only (allow-secret)

# Auth (Passport.js + express-session)
# Generate a strong secret: `node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"`
SESSION_SECRET=REPLACE_WITH_LONG_RANDOM_STRING
SESSION_COOKIE_NAME=sid

# Stripe (optional — only if billing module enabled)
# STRIPE_SECRET_KEY=sk_test_...
# STRIPE_WEBHOOK_SECRET=whsec_...

# Server
PORT={server-port}
```

Copy `.env.example` to `.env` and replace `SESSION_SECRET` with a real value before first run.

### Phase 3: Scaffold Backend (`server/`)

Read `references/backend.md` (beside this file) and write every file it lists, in order: 12 templates, from `server/package.json` through the database migrations. Skip each "only if" file whose module is not enabled.

### Phase 4: Scaffold Frontend (`client/`)

Read `references/frontend.md` (beside this file) and write every file it lists, in order: 18 templates, from `client/package.json` through the views. Skip each "only if" file whose module is not enabled.

### Phase 5: Generate CLAUDE.md (Claude Code) or AGENTS.md (Codex)

Generate a minimal CLAUDE.md at the project root. On Codex, write the same content to `AGENTS.md` instead, with `# AGENTS.md — {Project Name}` as the title line (write both files if the user wants both hosts):

````markdown
# CLAUDE.md — {Project Name}

## Project Overview

{Project Name} is a full-stack web application.

## Architecture

```
{project-name}/
├── client/            # Vue 3 + Vite + Tailwind CSS 4 + shadcn-vue
│   └── src/
│       ├── views/     # Page-level components
│       ├── components/ui/  # shadcn-vue primitives
│       ├── stores/    # Pinia stores
│       ├── composables/    # useApi (fetch wrapper)
│       └── router/    # Vue Router with auth guards
├── server/            # Node.js + Express 5 + Knex
│   └── src/
│       ├── routes/    # API routes
│       ├── middleware/ # requireAuth, asyncHandler
│       ├── lib/       # logger
│       └── services/  # auditLog{if audit}
│   └── db/migrations/ # Knex migrations
├── docker-compose.yml # PostgreSQL 17
└── package.json       # Root scripts
```

## Key Technologies

- **Frontend**: Vue 3 (Composition API) + Vite + Pinia + Tailwind CSS 4 + shadcn-vue
- **Backend**: Node.js + Express 5 + Passport.js + Knex
- **Database**: PostgreSQL 17 (Docker, port {db-port}) — default and only supported DB
- **Auth**: Passport.js local strategy (email + bcrypt password) with `express-session` backed by `connect-pg-simple` (sessions stored in the `session` table)

## Development Commands

```bash
npm run dev        # Start server + client concurrently
npm run db:up      # Start PostgreSQL container
npm run db:migrate # Run pending migrations
npm run db:reset   # Rollback all + re-migrate
npm run setup      # db:up + wait + db:migrate
```

Server: http://localhost:{server-port} | Client: http://localhost:{client-port}

## Environment Variables

See `server/.env.example` for all required variables.

## Code Patterns

- **asyncHandler**: wraps all Express routes — no try/catch boilerplate
- **useApi**: fetch wrapper with JSON parsing, error codes, auth redirect
- **Pinia dedup**: `_fetchPromise` pattern prevents duplicate fetches
- **Auth**: Passport `passport-local` strategy hashes/verifies passwords with bcrypt; sessions live in the Postgres `session` table via `connect-pg-simple` and ride on the `sid` cookie
- **DB queries**: always qualify column names in JOINs
````

### Phase 6: Install and Verify

Run these commands in order:

1. `cd {target-dir} && npm install`
2. `cd {target-dir}/server && npm install`
3. `cd {target-dir}/client && npm install`
4. `cd {target-dir}/client && npx shadcn-vue@latest init` (accept defaults: New York style, Zinc color, CSS variables yes)
5. `cd {target-dir}/client && npx shadcn-vue@latest add button input card badge separator dropdown-menu dialog avatar`
6. `cd {target-dir} && npm run db:up`
7. Wait 3 seconds for Postgres to start
8. `cd {target-dir} && npm run db:migrate`
9. Verify: `cd {target-dir}/server && node -e "import('./src/db.js')"` — should print "[DB] Connected"

Report to the user:
- Total files generated
- Which modules were included
- Next steps: set `SESSION_SECRET` in `server/.env` (generate one with `node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"`), run `npm run dev`, then visit the client URL and register your first user — that user will become the admin of the auto-created workspace.

## Rules

- **No TypeScript.** This stack uses plain JavaScript with JSDoc where needed.
- **No placeholder TODOs in generated code.** Every file must be functional. The dashboard is empty by design — it's not a TODO.
- **Express 5, not 4.** Use `express@^5.1.0`. Express 5 has built-in async error propagation but we still use asyncHandler for explicit error logging.
- **PostgreSQL is the only DB.** Knex is configured for the `pg` client and `connect-pg-simple` requires a Postgres-shaped session table. Do not introduce SQLite, MySQL, or alternate clients. If a project needs a different DB, it shouldn't use this skill.
- **Passport middleware order matters.** `express-session` MUST be mounted before `passport.initialize()` and `passport.session()`, and all three must be mounted before any route that calls `req.isAuthenticated()` or `req.user`. Auth routes that need the session (login/register/logout) must come after that block.
- **No third-party auth SDK.** Auth is fully self-hosted via `passport-local` + bcrypt. Do not add Descope, Auth0, Clerk, Firebase Auth, or any other identity SaaS — the whole point of this skill is owning the credential store.
- **bcrypt cost ≥ 12.** Always hash passwords at 12+ rounds. Never compare passwords with `===` — only via `bcrypt.compare`.
- **Generic auth errors.** Both "user not found" and "wrong password" must return the same `Invalid email or password` message to avoid user enumeration. The Passport strategy already does this — do not "improve" it by surfacing more detail.
- **dotenv absolute path.** Server loads `.env` via `resolve(__dirname, '../.env')` because nodemon runs from the project root, not server/.
- **Qualified column names.** Every Knex `.join()` must use `table.column` format to prevent ambiguous column errors.
- **JSONB stringify.** Always `JSON.stringify()` objects before inserting into JSONB columns.
- **parseWorkspaceSettings.** If workspaces are enabled, include a utility for safe JSONB settings parsing (handles string vs object, parse errors).
- **No domain logic.** This is a skeleton. Do not generate any business domain models, services, or features beyond auth/workspaces/profile/billing.
- **Working immediately.** After Phase 6, `npm run dev` must start both servers successfully (server on {server-port}, client on {client-port}).

## Error recovery

| Failure | Fix |
|---|---|
| `npm run db:up` fails because Docker is not running | Start Docker, then run `npm run db:up` again from the project root. |
| `npm run db:migrate` fails with `ECONNREFUSED` | Postgres is still starting: wait until `docker compose ps` shows the database up, then run the migration. |
| The db check prints `[DB] Connection failed: <message>` | `server/.env` does not match `docker-compose.yml`: check `DB_HOST`, `DB_PORT` (`{db-port}`), `DB_USER` and `DB_PASSWORD` against the compose file. |
| Logins succeed but `req.user` is undefined on later requests | Passport is mounted in the wrong order: `express-session`, then `passport.initialize()` and `passport.session()`, before any route that reads the session (Rules). |
| The server starts without its `.env` values under `npm run dev` | nodemon runs from the project root: load `.env` with `resolve(__dirname, '../.env')`, as the Rules say. |
