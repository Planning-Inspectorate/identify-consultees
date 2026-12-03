# Documentation

Everything written down about this service is in this folder. That is the directory GitHub, and a team taking the service on, look in. The [root README](../README.md) covers only running the service locally and links here for everything else.

The pages are plain Markdown, so one can be copied to Confluence. Pages whose title starts with **[Move to Confluence]** are non-technical (service handover, policy, business process, open decisions). The client is moving them into their own Confluence instance, and they will be removed from this repository afterwards. Everything else stays here as technical documentation.

Outside this folder: the [config guide](../config/README.md), the [manage app](../apps/manage/README.md), the [contracts](../contracts/README.md) and the [database package](../packages/database/src/README.md) each have their own README.

| To | Read |
| -- | ---- |
| Take the service on | [Handover](./handover.md) |
| See how it fits together, what is built, and what is not | [Overview](./overview.md) |
| Run it locally | [Local development](./local-development.md) |
| Change pages or journeys | [Web app](./web-app.md), then [Frontend conventions](./frontend-conventions.md) |
| Work on the maps | [How the maps are built](./interactive-map.md). Colours and static-map rules: [GIS styling](./maps.md) |
| **See how distances, buffers and borders are calculated, and what is simplified** | [**Distances, buffers and simplification**](./data/distances-and-geometry.md) |
| Work on the screening | [Screening service](./screening-service.md), then [Screening engine](./data/screening-engine.md) |
| Work on the data | [Data model and loading](./data/data-model.md), [Reference data](./data/reference-data.md), [Screening issues](./data/screening-issues.md) |
| Add or fix tests | [Testing](./testing.md) |
| Check the error pages | [Error pages](./error-pages.md) |
| Reuse the code, or see what stays unpublished | [Open source](./open-source.md) |
| Deploy, or load data | [Deployment](./deployment.md) |
| Respond to an alert, rotate a secret, roll back | [Runbook](./runbook.md) |
| Change a ruleset, the report or a distance | [`config/README.md`](../config/README.md) |
| Upgrade GOV.UK Frontend | [Updating GOV.UK Frontend](./update-govuk-frontend.md) |
| See what CI checks, and what is not in CI | [Quality and monitoring](./quality-and-monitoring.md) |
| Pull a failing pipeline log | [CI logs](./azure-devops-ci-logs.md) |
| Change the Node.js version the pipelines use | [Node.js version](./node-version.md) |
| Understand the 7-day dependency cooldown, or take an urgent security fix | [Dependency cooldown](./dependency-cooldown.md) |
| Understand Front Door and HTTP | [HTTP and Front Door](./http-and-front-door.md) |
| Read the manual GIS process this replaces | [Shapefile upload and report](./gis-shapefile-upload-and-report.md) |

Incident notes, kept because the failure returns if the constraint is forgotten: [msal-node 7 sign-in nonce](./msal-node-7-nonce.md) and the [shared nvm install lock](./node-script-shared-nvm-install-lock.md).

Also outside this folder: [`AGENTS.md`](../AGENTS.md), [`CONTRIBUTING.md`](../CONTRIBUTING.md), [`ACCESSIBILITY.md`](../ACCESSIBILITY.md), [`SECURITY.md`](../SECURITY.md), and the [Python function](../apps/function-python/README.md).

Figures (row counts, timings) were measured in October 2026 against the full reference data: 18,258 consultee areas and 282 case boundaries.
