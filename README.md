# Identify consultees

Finds who must be consulted about a Nationally Significant Infrastructure Project, by screening its site boundary against consultee areas.

| Path | What |
| ---- | ---- |
| `apps/manage` | Web app: Express, Nunjucks, GOV.UK Frontend |
| `apps/function-python` | Python Azure Function: runs the screening, and reads CBOS |
| `packages/database` | Prisma schema, migrations, geospatial SQL, rulesets, data import |
| `config` | **What the service does**: rulesets, report, map and distance settings. See [`config/README.md`](./config/README.md) |
| `infrastructure` | Terraform for Azure |
| `docs` | How the service works and how to keep it. Start at [`docs/README.md`](./docs/README.md) |

## Documentation

Start with the [handover](./docs/handover.md) if you are taking the service on. The [documentation index](./docs/README.md) lists the rest. Pages there are plain Markdown, so each one can be copied to Confluence.

| You need to | Read |
| ----------- | ---- |
| Take the service on, and keep it patched, accessible and on the design system | [Handover](./docs/handover.md) |
| See how the pieces fit, what is built, and what is not | [Overview](./docs/overview.md) |
| Run it locally, or fix a local problem | [Run it locally](#run-it-locally) below, then [Local development](./docs/local-development.md) |
| Change a page, the schema, or Azure | [Contributing](./CONTRIBUTING.md) |
| Change a ruleset, the report, a distance, or map colours without code | [`config/README.md`](./config/README.md) |
| Change a page or journey | [Web app](./docs/web-app.md), then [Frontend conventions](./docs/frontend-conventions.md) |
| Work on the maps | [How the maps are built](./docs/interactive-map.md), including [updating the Defra component without editing it](./docs/interactive-map.md#the-defra-map-component). Colours, hatches and static-map rules: [`docs/maps.md`](./docs/maps.md) |
| **See how distances, buffers and borders are calculated, and what is simplified** | [**Distances, buffers and simplification**](./docs/data/distances-and-geometry.md) |
| Work on screening | [Screening service](./docs/screening-service.md), then [Screening engine](./docs/data/screening-engine.md) |
| Work on the data | [Data model and loading](./docs/data/data-model.md), [Reference data](./docs/data/reference-data.md), [Screening issues](./docs/data/screening-issues.md) |
| Add or fix tests | [Testing](./docs/testing.md) |
| See an error page, or use the QA triggers | [Error pages](./docs/error-pages.md) |
| Deploy, or load data into an environment | [Deployment](./docs/deployment.md) and [`infrastructure/README.md`](./infrastructure/README.md) |
| Respond to an alert, rotate a secret, roll back | [Runbook](./docs/runbook.md) |
| Meet the accessibility bar, and keep it | [ACCESSIBILITY.md](./ACCESSIBILITY.md) |
| Report a vulnerability, or see how patching works | [SECURITY.md](./SECURITY.md) |
| Reuse the code, or see what stays unpublished | [Open source](./docs/open-source.md) |
| Change the Node.js version the pipelines use | [Node.js version](./docs/node-version.md) |
| Upgrade GOV.UK Frontend, MoJ ports, or PINS core | [Updating GOV.UK Frontend](./docs/update-govuk-frontend.md) and [Handover](./docs/handover.md#keeping-the-design-system-current) |
| See what CI checks, and what is deliberately not in CI | [Quality and monitoring](./docs/quality-and-monitoring.md) |
| Pull a failing Azure DevOps log | [CI logs](./docs/azure-devops-ci-logs.md) |
| Understand Front Door, HTTP/2 and the origin | [HTTP and Front Door](./docs/http-and-front-door.md) |
| Read the manual GIS process this service replaces | [Shapefile upload and report](./docs/gis-shapefile-upload-and-report.md) |
| Follow toolchain, PR and GDS rules | [AGENTS.md](./AGENTS.md) |
| Work in one app | [Web app README](./apps/manage/README.md), [Python function README](./apps/function-python/README.md), [database package](./packages/database/src/README.md), [manage ↔ function contracts](./contracts/README.md) |

Two incident notes, kept because the failure comes back if the constraint is forgotten: [msal-node 7 sign-in nonce](./docs/msal-node-7-nonce.md) and the [shared nvm install lock](./docs/node-script-shared-nvm-install-lock.md) on Azure Pipelines.

## Before go-live

The prototype pages (`/components`, `/map-layers-demo`, the consultee-area comparison routes) are already gone. Do not follow an old removal list for them.

Still open, and written up in [Overview: before go-live](./docs/overview.md#before-go-live):

- **QA tools** stay on locally and on Dev and Test (`ENVIRONMENT` of `dev` or `test`, with `QA_TOOLS_ENABLED`). They serve `/error-test` and honour `?test-fail=`. Training and Prod refuse them, so those routes 404 and the parameter does nothing. How to use them: [Error pages](./docs/error-pages.md).
- The **accessibility statement** route exists, but its footer link stays hidden until the content has been audited (`hidden: true` in `apps/manage/src/util/config-middleware.ts`).
- The help page still says "to be confirmed" for contacts and ruleset-change timescales (`apps/manage/src/app/views/help/view.njk`).

## Run it locally

You need Node.js 24 ([`.nvmrc`](./.nvmrc)), Docker, Python 3.14 and Azure Functions Core Tools (`npm install -g azure-functions-core-tools@4`).

```bash
nvm use
npm run check-toolchain
npm ci
npm start
```

Then open http://localhost:8090. `npm start` writes the `.env` files (sign-in disabled), starts SQL Server in Docker on port 1434, migrates and seeds it, and runs the Python function (port 7071) and the web app. `Ctrl+C` stops them; `docker compose down` stops SQL Server.

> **`npm start` and `npm run db-seed` replace the consultee areas in use with the 80-area sample.** Case boundaries are merged. If you've loaded the full reference data locally, apply migrations with `npm run db-migrate-prod` and start the app and function without `npm start`.

On Apple Silicon, SQL Server runs under `linux/amd64` emulation (Azure SQL Edge has no `GEOGRAPHY`). Sign-in, settings and troubleshooting: [`docs/local-development.md`](./docs/local-development.md).

## Scripts

| Script | What |
| ------ | ---- |
| `npm start` | Everything above |
| `npm run db-migrate-prod` | Apply migrations. To write one, see [`packages/database/src/README.md`](./packages/database/src/README.md) |
| `npm run db-seed` | Load the sample data (replaces the consultee areas in use) |
| `npm run db-import -- --type=<consultee-areas\|case-boundaries> --file=<path>` | Import a GeoJSON file |
| `npm run db-import-from-blob -- --type=<...> --blob=<name>` | Import a GeoJSON blob from the app's storage |
| `npm run check-config` | Check the files in `config/` in about a second, naming anything wrong. See [`config/README.md`](./config/README.md) |
| `npm run lint`, `npm run check-types`, `npm run format-prettier-check` | Static checks |
| `npm test` | Unit tests, the 100% coverage gate and Playwright (needs the seeded database) |
| `npm run playwright:install` | Install the Playwright browsers, once |

## Editors

`npm run check-types` uses [`tsconfig.check.json`](./tsconfig.check.json) (stricter, TypeScript 7). The root [`tsconfig.json`](./tsconfig.json) stays compatible with the editor's TypeScript service: in VS Code or Cursor, choose **Use Workspace Version** if asked. WebStorm run configurations are included; set the Node interpreter under Settings > Languages and Frameworks > Node.js.
