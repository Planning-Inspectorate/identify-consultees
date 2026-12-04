# Documentation

Technical documentation for running and changing this service lives in this folder. The [root README](../README.md) covers only running the service locally and links here for everything else.

The documentation that was in this repository has been copied to the Planning Inspectorate Confluence space. The service team edits it there, and decides which pages to keep. Everything was copied so the move did not drop anything. A wording change on Confluence does not need a pull request.

This folder keeps the pages that have to stay next to the code they describe, so a change and its explanation are reviewed together. These now live only in Confluence:

- the service-team handover
- open-source ownership, and what stays unpublished
- the manual GIS shapefile process this service replaces
- known screening data issues, and the open questions for the business to agree

Git history still has those pages.

Outside this folder: the [config guide](../config/README.md), the [manage app](../apps/manage/README.md), the [contracts](../contracts/README.md) and the [database package](../packages/database/src/README.md) each have their own README.

| To | Read |
| -- | ---- |
| See how it fits together, what is built, and what is not | [Overview](./overview.md) |
| Run it locally | [Local development](./local-development.md) |
| Change pages or journeys | [Web app](./web-app.md), then [Frontend conventions](./frontend-conventions.md) |
| Work on the maps | [How the maps are built](./interactive-map.md). Colours and static-map rules: [GIS styling](./maps.md) |
| **See how distances, buffers and borders are calculated, and what is simplified** | [**Distances, buffers and simplification**](./data/distances-and-geometry.md) |
| Work on the screening | [Screening service](./screening-service.md), then [Screening engine](./data/screening-engine.md) |
| Work on the data | [Data model and loading](./data/data-model.md), [Reference data](./data/reference-data.md) |
| Add or fix tests | [Testing](./testing.md) |
| Check the error pages | [Error pages](./error-pages.md) |
| Deploy, or load data | [Deployment](./deployment.md) |
| Respond to an alert, rotate a secret, roll back | [Runbook](./runbook.md) |
| Change a ruleset, the report or a distance | [`config/README.md`](../config/README.md) |
| Upgrade GOV.UK Frontend | [Updating GOV.UK Frontend](./update-govuk-frontend.md) |
| See what CI checks, and what is not in CI | [Quality and monitoring](./quality-and-monitoring.md) |
| Pull a failing pipeline log | [CI logs](./azure-devops-ci-logs.md) |
| Change the Node.js version the pipelines use | [Node.js version](./node-version.md) |
| Understand the 7-day dependency cooldown, or take an urgent security fix | [Dependency cooldown](./dependency-cooldown.md) |
| Understand Front Door and HTTP | [HTTP and Front Door](./http-and-front-door.md) |

Incident notes, kept because the failure returns if the constraint is forgotten: [msal-node 7 sign-in nonce](./msal-node-7-nonce.md) and the [shared nvm install lock](./node-script-shared-nvm-install-lock.md).

Also outside this folder: [`AGENTS.md`](../AGENTS.md), [`CONTRIBUTING.md`](../CONTRIBUTING.md), [`ACCESSIBILITY.md`](../ACCESSIBILITY.md), [`SECURITY.md`](../SECURITY.md), and the [Python function](../apps/function-python/README.md).

Figures (row counts, timings) were measured in October 2026 against the full reference data: 18,258 consultee areas and 282 case boundaries.
