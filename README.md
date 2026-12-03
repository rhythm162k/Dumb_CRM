<div align="center">

<img src="./apps/web/public/images/favicon.png" alt="Dumb CRM logo" width="280" />

### A focused, multi-tenant CRM for managing customer relationships and sales workflows.

[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-UI-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Node.js](https://img.shields.io/badge/Node.js-Backend-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![MongoDB](https://img.shields.io/badge/MongoDB-Database-47A248?logo=mongodb&logoColor=white)](https://www.mongodb.com/)
[![License](https://img.shields.io/badge/License-ISC-lightgrey)](LICENSE)

**[Live Demo](https://dumb-crm-bjby.onrender.com) · [Report a Bug](https://github.com/rhythm162k/Dumb_CRM/issues) · [Request a Feature](https://github.com/rhythm162k/Dumb_CRM/issues)**

</div>

---

## Overview

Dumb CRM is a lightweight customer relationship management application built to help small teams organize their customer data and sales activities without the overhead of an overly complex CRM.

It brings contacts, companies, deals, and day-to-day activities into one workspace, with an emphasis on **usability, data quality, and secure access to customer information**.

## ✨ Features

- **Customer management** — Create, update, search, and organize contacts and companies.
- **Sales pipeline** — Track deals through customizable workflow stages using a Kanban-style board.
- **Activities and tasks** — Keep notes and record calls, emails, meetings, and follow-up tasks against CRM records.
- **CSV import and export** — Import contacts with column mapping, validation, and a dry-run preview; export CRM data to CSV.
- **Workspace collaboration** — Organize data by workspace and manage members with `owner`, `admin`, and `member` roles.
- **Audit trail** — Record important data changes and review workspace activity.
- **Authentication** — Email/password authentication, Google OAuth, secure session cookies, email verification, and password reset flows.

## 🔐 Security & Data Integrity

Security is part of the application architecture, not just the login flow.

- **Multi-tenant isolation:** The API checks workspace membership and scopes CRM queries and joins to that workspace.
- **Role-based access control:** Centralized permission checks control access to workspace operations.
- **Secure sessions:** Short-lived JWT access tokens and refresh tokens are managed through HTTP-only cookies.
- **Request protection:** CORS restrictions, origin checks for state-changing requests, security headers, and rate limiting.
- **Validated input:** Shared Zod schemas validate data at the application boundary.
- **Safer CSV handling:** Import operations support validation and dry-run rollback; exports guard against spreadsheet formula injection.
- **Audit logging:** Important mutations and data operations are recorded for traceability.

## 🧱 Tech Stack

| Area              | Technologies                              |
| ----------------- | ----------------------------------------- |
| Frontend          | React, TypeScript, Vite, CSS              |
| Backend           | Node.js, Express, TypeScript              |
| Database          | MongoDB replica set                       |
| Database driver   | MongoDB Node.js driver                    |
| Validation        | Zod                                       |
| Authentication    | JWT, bcrypt, Google OAuth                 |
| Architecture      | npm workspaces monorepo                   |
| Testing & quality | Vitest, TypeScript checks, GitHub Actions |

## 🏛️ Architecture

The project is organized as an npm workspaces monorepo with separate frontend and backend applications and a shared package for validation schemas, permissions, and business constants.

```mermaid
flowchart TD
    U[User] --> WEB[React + Vite Frontend]
    WEB --> API[Express + TypeScript API]
    API --> AUTH[Authentication & Authorization]
    API --> SHARED[Shared Zod Schemas & Permissions]
    API --> DB[MongoDB Node.js driver]
    DB --> Mongo[(MongoDB)]
    PG --> RLS[Row-Level Security]
```

### Repository structure

```text
Dumb_CRM/
├── apps/
│   ├── api/          # Express backend, routes, services, database
│   └── web/          # React frontend
├── packages/
│   └── shared/       # Shared schemas, permissions, and constants
├── docker-compose.yml
├── .env.example
└── package.json
```

## 🚀 Run Locally

Use Node.js 20 or later, npm, and Docker Compose. From the repository root:

```bash
npm ci
test -f .env || cp .env.example .env
docker compose up -d --wait db
npm run dev
```

If you already have a `.env` file, add these MongoDB settings to it and retain your existing JWT and integration settings.

```dotenv
MONGODB_URI=mongodb://127.0.0.1:27017/?replicaSet=crm&directConnection=true
MONGODB_DB=crm
WEB_ORIGIN=http://localhost:5173
```

Open <http://localhost:5173>. The API listens on port 4000 and reports MongoDB readiness at <http://localhost:4000/health>. It creates the collections and indexes at startup. Compose starts a single-node replica set so local development uses the same transaction semantics as production. The local MongoDB port is published on loopback. If this checkout already runs the PostgreSQL Compose service, export its data before recreating the `db` service. The old PostgreSQL volume stays on disk.

To run the API in Docker as well, use `docker compose --profile full up -d --build` and start the frontend with `npm run dev -w apps/web`.

## 🧪 Quality Checks

```bash
docker compose up -d --wait db
npm run lint
npm run typecheck
npm test
npm run build
```

API tests use `crm_test` by default. Set `TEST_MONGODB_URI` and `TEST_MONGODB_DB` to override the test database. The test database name must end with `_test` because integration tests clear its collections.

## Move existing PostgreSQL data

Skip the import for a fresh install. The transfer uses `psql` and a MongoDB database dedicated to the cutover. It preserves record and workspace IDs, links, users and password hashes, memberships, token state, audit metadata, timestamps, and deal amounts.

1. Back up PostgreSQL. For the final export, pause writes to the old CRM until the cutover is verified. Supply the source connection using `psql` connection settings such as `PGHOST`, `PGDATABASE`, and `PGUSER`, and use `.pgpass` or `PGPASSFILE` for the password. Export using a role that can read every CRM table through the existing PostgreSQL policies. The export enforces that requirement.
2. Export a consistent snapshot to a private file outside the repository.

   ```bash
   umask 077
   psql -X -qAt -v ON_ERROR_STOP=1 -f scripts/export-postgres.sql > /path/to/crm-export.ndjson
   ```

3. Set `MONGODB_URI` in your shell to the target connection URI. Import into a fresh database before you point the app at it.

   ```bash
   MONGODB_DB=crm_migrated npm run db:import-postgres -- /path/to/crm-export.ndjson
   ```

4. Verify the per-collection counts and test sign-in, the dashboard, and workspace access against the imported database. The API refuses to start against an incomplete import. If the import fails, use a fresh target database for the retry. Protect the export file as a database backup because it contains customer data and credential hashes.

## Keep the existing Render deploy running

Check **Settings → Build & Deploy** for each live Render service and confirm its linked branch and Auto-Deploy setting. Push the MongoDB work to a separate branch that none of those services follows. Keep it out of their linked branches until you are ready to switch. For a preview, create a separate Render service and use its own MongoDB database. [Render deploy settings](https://render.com/docs/deploys)

When ready to switch the live service, set Auto-Deploy to **Off** during the cutover. Provision an authenticated MongoDB replica set that Render can reach and transfer your data first. Set `MONGODB_URI` and `MONGODB_DB` on the API service, retain `JWT_ACCESS_SECRET` and the existing web and integration settings, and remove any PostgreSQL migration command from Render's build or pre-deploy settings. A Docker service can use `apps/api/Dockerfile` with its default command. For a native Node service at the repo root, use `npm ci --include=dev && npm run build -w apps/api` to build and `npm run start -w apps/api` to start. Use `/live` for the Render health check and verify `/health` after deploying the selected commit. Keep the PostgreSQL backup and previous deploy available through verification.

## 🗺️ API Structure

CRM resources are scoped to a workspace. The main resource routes follow this pattern:

```text
/api/workspaces/:workspaceId/
```

The API includes routes for:

- Contacts
- Companies
- Deals
- Activities and tasks
- Workspace membership
- Dashboard metrics
- Audit logs

Authentication and account-management endpoints are grouped under `/api/auth`.

## 💡 Design Goals

Dumb CRM was built around a few practical problems found in everyday CRM workflows:

| Problem                                   | Product decision                                                    |
| ----------------------------------------- | ------------------------------------------------------------------- |
| Poor usability leads to low adoption      | Keep common workflows focused and avoid unnecessary complexity.     |
| Incomplete or duplicated customer records | Validate incoming data and enforce data integrity rules.            |
| Messy spreadsheet migrations              | Provide CSV mapping, preview, validation, and dry-run import.       |
| Customer data needs careful protection    | Apply authentication, role-based permissions, and tenant isolation. |
| Data gets trapped in disconnected tools   | Support CSV export and provide a structured REST API.               |

## 📌 Project Status

Dumb CRM is a deployed personal project. The live application is available through the demo link at the top of this README.

---

<div align="center">

**Built with care by [Rhythm](https://github.com/rhythm162k)**

If you find a bug or have an idea, feel free to [open an issue](https://github.com/rhythm162k/Dumb_CRM/issues).

</div>
