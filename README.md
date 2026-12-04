# Identify consultees

Finds who must be consulted about a Nationally Significant Infrastructure Project, by screening its site boundary against consultee areas.

## Requirements

- Node.js 24 ([`.nvmrc`](./.nvmrc)) with the bundled npm 11
- Docker, for SQL Server (it needs `GEOGRAPHY`, so Azure SQL Edge will not do; on Apple Silicon it runs under `linux/amd64` emulation)
- Python 3.14, for the screening function
- Azure Functions Core Tools: `npm install -g azure-functions-core-tools@4`

## Run it locally

```bash
nvm use
npm run check-toolchain
npm ci
npm start
```

Then open http://localhost:8090.

`npm start` writes the `.env` files (sign-in disabled), starts SQL Server in Docker on port 1434, migrates and seeds it, and runs the Python function (port 7071) and the web app. `Ctrl+C` stops them; `docker compose down` stops SQL Server.

> **`npm start` and `npm run db-seed` replace the consultee areas in use with the 80-area sample.** Case boundaries are merged. If you've loaded the full reference data locally, apply migrations with `npm run db-migrate-prod` and start the app and function without `npm start`.

Configuration, scripts, editor setup and troubleshooting are in [`docs/local-development.md`](./docs/local-development.md). Technical documentation is indexed in [`docs/README.md`](./docs/README.md). The wider service documentation, including handover and process notes, is in the Planning Inspectorate Confluence.
