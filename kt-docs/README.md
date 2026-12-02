# Identify consultees: knowledge transfer

How the service works and how to work on it. Plain Markdown, so each file can become a Confluence page.

| To | Read |
| -- | ---- |
| Take the service on, and keep it secure, accessible and up to date | [Handover](./handover.md) |
| Understand the service | [Overview](./overview.md) |
| Run it locally, or fix a local problem | [Local development](./local-development.md) |
| Change pages or journeys | [Web app](./web-app.md), then [Frontend conventions](./frontend-conventions.md) |
| Work on the maps | [Maps](./maps.md) |
| Work on the screening | [Screening service](./screening-service.md), then [Screening engine](./data/screening-engine.md) |
| Add or fix tests | [Testing](./testing.md) |
| Check the error pages | [Error pages](./error-pages.md) |
| Deploy, or load data into an environment | [Deployment](./deployment.md), then [Data model and loading](./data/data-model.md) |
| Respond to an alert, rotate a secret, roll back | [Runbook](./runbook.md) |
| Work on the data | [Data model and loading](./data/data-model.md), [Reference data](./data/reference-data.md), [Screening issues](./data/screening-issues.md) |
| Change a ruleset, the report or a distance | [`config/README.md`](../config/README.md) |

Also: the [root README](../README.md) (clone and run), [`AGENTS.md`](../AGENTS.md), [`CONTRIBUTING.md`](../CONTRIBUTING.md), the [Python function](../apps/function-python/README.md), and [today's manual GIS process](../docs/gis-shapefile-upload-and-report.md), which the service replaces.

Figures (row counts, timings) were measured in October 2026 against the full reference data: 18,258 consultee areas and 282 case boundaries.
