# Deployment Guide

## Prerequisites

- Cloudflare account with Workers, D1, Durable Objects, and Pages enabled
- GitHub repository secrets:
  - `CLOUDFLARE_API_TOKEN` — API token with Workers/D1/Pages permissions
  - `CLOUDFLARE_ACCOUNT_ID` — Cloudflare account ID

## DNS Configuration

### Backend (kaboo-api.warid.web.id)

1. In Cloudflare dashboard, go to DNS for `warid.web.id`
2. Add CNAME record:
   - Name: `kaboo-api`
   - Target: `kaboo-api.<your-subdomain>.workers.dev`
   - Proxy status: Proxied
3. In Workers & Pages, add custom domain `kaboo-api.warid.web.id` to the `kaboo-api` worker

### Frontend (kaboo.warid.web.id)

1. In Cloudflare dashboard, go to DNS for `warid.web.id`
2. Add CNAME record:
   - Name: `kaboo`
   - Target: `<project-name>.pages.dev`
   - Proxy status: Proxied
3. In Pages, add custom domain `kaboo.warid.web.id` to the project

## First-Time Setup

### Create D1 Database

```bash
wrangler d1 create kaboo-db
```

Copy the returned `database_id` into `wrangler.toml`.

### Apply Schema

```bash
wrangler d1 migrations apply kaboo-db --remote
```

### Create Durable Object Migration

The `wrangler.toml` already includes the DO migration tag `v1` with `GameRoom` class.

## Deployment

All deployments happen via GitHub Actions on push to `main`:

- **Backend** (`kaboo-api/.github/workflows/deploy.yml`): test → D1 migrate → wrangler deploy
- **Frontend** (`kaboo-fe/.github/workflows/deploy.yml`): test → next build → pages deploy

## Environment Variables

### Frontend (.env)

```
NEXT_PUBLIC_API_URL=https://kaboo-api.warid.web.id
NEXT_PUBLIC_IS_ONLINE=true
```

### Backend (wrangler.toml)

No environment secrets needed in `wrangler.toml` — D1 and DO bindings are configured via the Cloudflare dashboard after first deploy.

## Rollback

To rollback a Worker deploy, use the Cloudflare dashboard version history or:

```bash
wrangler rollback <version-id>
```

For Pages, use the deploy history in the dashboard to promote a previous deployment.
