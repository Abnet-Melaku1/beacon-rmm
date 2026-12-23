# Beacon RMM

[![CI](https://github.com/Abnet-Melaku1/beacon-rmm/actions/workflows/ci.yml/badge.svg)](https://github.com/Abnet-Melaku1/beacon-rmm/actions/workflows/ci.yml)

A multi-tenant Remote Monitoring & Management platform. A lightweight Go agent on each machine
reports CPU, RAM and disk; the API ingests heartbeats, a live dashboard shows devices online/offline,
alerts fire on problems, and admins run signed remote commands with a full audit log.

> **Status:** early development (Stage 1 — agent, API and dashboard).

## Stack

NestJS (Fastify) · PostgreSQL + TimescaleDB · Redis · Go agent · React + Vite · pnpm workspaces

## Requirements

- Node.js 26 (see `.nvmrc`)
- pnpm 10 (version pinned in `package.json`)
- Docker with Compose
- Go 1.27 (for the agent)

## Getting started

```bash
# install dependencies
pnpm install

# create local settings, then start Postgres + TimescaleDB and Redis
cp infra/.env.example infra/.env
docker compose -f infra/docker-compose.yml up -d --wait

# create the API settings and the database tables
cp apps/api/.env.example apps/api/.env
pnpm --filter api db:migrate

# run the API in watch mode: http://127.0.0.1:3000/health/ready
pnpm --filter api dev

# in a second terminal: run the worker that moves heartbeats from Redis to Postgres
pnpm --filter api dev:worker

# create a user in the demo tenant and print its generated password once
pnpm --filter api create-user you@example.com owner

# log in: the access token is in the body, the refresh token in an HttpOnly cookie
curl -i -H 'content-type: application/json' -d '{"email":"you@example.com","password":"..."}' http://127.0.0.1:3000/v1/auth/login

# create a demo tenant and print a single-use token for enrolling one device
pnpm --filter api enrollment-token

# enroll this machine with that token, then send a heartbeat every 10 s (Ctrl+C stops it)
cd agent
go run ./cmd/agent enroll -server http://127.0.0.1:3000 -token bcn_enroll_...
go run ./cmd/agent run

# lint, format check and typecheck
pnpm check

# unit and integration tests (integration tests start their own containers)
pnpm test

# agent tests
cd agent && go test ./...
```

## Results

Performance targets will be listed here only once they have been measured.
