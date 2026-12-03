# [Move to Confluence] Handover for the service team

Identify consultees is an internal Planning Inspectorate service. A case officer picks a Nationally Significant Infrastructure Project, the service screens the site boundary against the areas consultees cover, and the officer reviews, edits and downloads the list. It replaces the [manual GIS process](./gis-shapefile-upload-and-report.md).

This page is the map. Each section says what to do and links to the doc that has the steps. Read [Overview](./overview.md) once for how the pieces fit, then use the table.

| You need to                                       | Read                                                                                                                                                  |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Understand the journeys and what is not built yet | [Overview](./overview.md)                                                                                                                             |
| Run it, or fix a local problem                    | [Local development](./local-development.md) and the [root README](../README.md)                                                                       |
| Change a page, a ruleset, the schema, or Azure    | [Contributing](../CONTRIBUTING.md) — the "where to make it" table                                                                                     |
| Ship, load data, or roll back                     | [Deployment](./deployment.md) and the [runbook](./runbook.md)                                                                                         |
| Respond to an alert or rotate a secret            | [Runbook](./runbook.md)                                                                                                                               |
| Change behaviour without code                     | [`config/README.md`](../config/README.md)                                                                                                             |
| See why a line of code is the way it is           | The comment on that code. Comments record the constraint, not a restatement of the line. [Contributing](../CONTRIBUTING.md#explaining-it) is the rule |

Figures in the knowledge-transfer docs (row counts, timings) were measured in October 2026.

## How it is run

Four Azure environments: **Dev**, **Test**, **Training**, **Prod**. Terraform is in `infrastructure/`. Merging to `main` builds the web image and the Python function, then deploys Dev → Test → Training → Prod through a staging slot and a swap. Schema migrations can run without an app deploy. Reference data is loaded by separate pipelines, not by the app release.

Things that surprise a new team:

- `GET /health` is **always HTTP 200**. A dead database is `"database":"ERROR"` in the body. Check the body. See the [runbook](./runbook.md).
- Alerts email the `consultees-tech` and `consultees-service-manager` action groups. The receiver list is edited in the Azure portal, not in Terraform. That list is the rota — keep it current.
- Deploys to one environment must not overlap. Each Azure DevOps environment needs an Exclusive lock check. See [Deployment](./deployment.md#overlapping-deploys).
- `npm start` and `npm run db-seed` **replace** the local consultee areas with the 80-area sample. Do not use them against a machine that has the full dataset.
- QA tools are on locally and on Dev and Test: `/error-test` and `?test-fail=`. Training and Prod refuse them, and `QA_TOOLS_ENABLED` cannot turn them on. How to use them is in [Error pages](./error-pages.md). The old prototype pages (`/components`, `/map-layers-demo`) are already removed.
- The help page still has "to be confirmed" contacts and ruleset-change timescales (`apps/manage/src/app/views/help/view.njk`). Agree them with D&D and fill them in. That is on the [overview go-live list](./overview.md#before-go-live).

## Keeping it secure

Patches land on `main` and release from there. Older tags are not patched. Report a vulnerability through [SECURITY.md](../SECURITY.md) — the Government Vulnerability Reporting Service is the preferred route. Do not open a public issue for a live vulnerability.

### What already runs

| Check                                   | When                                                                                                                                                                                                                                                | What to do with a failure                                                                                                                                  |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Dependabot](../.github/dependabot.yml) | Weekly. npm (grouped: production, development, and Prisma together), Terraform on Tuesday, pip and Docker on Wednesday. Each has a 7-day cooldown, matched for manual installs by `min-release-age=7` in `.npmrc` ([why](./dependency-cooldown.md)) | Review the PR. Land it only when `main` was green first and the PR's checks are green. The steps are [Dependency updates](../AGENTS.md#dependency-updates) |
| `npm audit --audit-level=high`          | Every PR                                                                                                                                                                                                                                            | Fix or replace the package. A high finding fails the build                                                                                                 |
| CodeQL                                  | GitHub check on the PR                                                                                                                                                                                                                              | Read the finding. Don't dismiss it to get the PR green                                                                                                     |
| Python                                  | `requirements.txt` in `apps/function-python`, pinned, updated by the Wednesday Dependabot group                                                                                                                                                     | Same green-pipeline rule. Runtime is Python 3.14                                                                                                           |
| Docker base image                       | `apps/manage/Dockerfile` is `node:24-alpine` (major only)                                                                                                                                                                                           | A Dependabot PR here is a **major** Node bump. Treat it as a toolchain change, not a routine patch                                                         |
| Header check                            | `e2e/pages.security.e2e.spec.ts`                                                                                                                                                                                                                    | Keep the OWASP headers asserted when middleware changes                                                                                                    |

Node is pinned to **24.x**, with a security floor (`engines.node`, currently `^24.22.1`), not an exact patch. Routine Node releases need no repo change. Do not add an exact Node or npm pin. Where that pin is set, what it changes, and how to move it are in [Node.js version](./node-version.md). Dependencies are not taken until they are 7 days old: the reasons, and how to take an urgent security fix, are in [Dependency cooldown](./dependency-cooldown.md). After any lockfile change, `npm run check-toolchain` must pass. Prisma's CLI and the `@prisma/*` packages move together, and not onto a `-rc` or `-next`.

### Secrets and data

Rotation steps are in the [runbook](./runbook.md#rotating-secrets). In short: Terraform-owned passwords are rotated by replacing the Terraform resource, not by editing Key Vault by hand. The Entra client secret and the OS Maps API key are the two you set outside Terraform.

Do not commit secrets, connection strings, production extracts, or real personal data — not in git, tickets, Confluence attachments, fixtures, or screenshots. Logs must not contain screening payloads or session contents. Case boundaries and consultee names are operational data: keep them in the database and blob storage for that environment.

The function app is private-endpoint only and checks a shared API key. The web app sends that key. Rotating it needs both apps restarted in the same short window, or screening returns 401.

## Keeping it accessible

The service is an internal website. The [2018 accessibility regulations](https://www.gov.uk/guidance/make-your-website-or-app-accessible-and-publish-an-accessibility-statement) still apply to intranets published after 23 September 2019. The bar is **WCAG 2.2 AA**. The build rules, the newer criteria to check by hand, and the map-specific risks are in [ACCESSIBILITY.md](../ACCESSIBILITY.md).

On every UI change:

1. Use a GOV.UK Frontend or `@planning-inspectorate/core` component. Do not hand-write a button, input, radio, table, or error summary.
2. Keep the axe tests green and add a case for a new page ([Testing](./testing.md)).
3. Complete the journey with the keyboard only, and check 400% zoom.
4. Use VoiceOver when the change touches the map, an error summary, or a table with controls.
5. Automated tools find roughly a third of real issues. The manual pass is the rest.

The accessibility statement route exists (`/accessibility-statement`) but its footer link is hidden until the content has had a proper audit. After the audit, remove `hidden: true` on that footer link (see [Overview: before go-live](./overview.md#before-go-live)). Publish the statement from the [GDS model](https://www.gov.uk/guidance/model-accessibility-statement), list known issues, and give a contact route. Review it when a significant page changes, and at least once a year.

When GOV.UK Frontend or the Design System ships an accessibility fix, take the upgrade (below). That is how most component-level fixes arrive. Record a barrier you cannot fix yet so it can go in the statement. Do not ship it silently.

Subscribe to the [Service Manual accessibility updates](https://www.gov.uk/service-manual/helping-people-to-use-your-service/making-your-service-accessible-an-introduction) and the [WCAG 2.2 guidance](https://www.gov.uk/service-manual/helping-people-to-use-your-service/understanding-wcag). A new success criterion is a backlog item, not a note in a chat.

## Keeping the design system current

The UI is Nunjucks plus vanilla JavaScript. There is no React application. `react` and `preact` in `package.json` exist so `npm ci` can resolve peer dependencies — leave them alone ([AGENTS.md](../AGENTS.md)).

### Defra interactive map

Defra maintains `@defra/interactive-map`. Update it regularly so accessibility and performance fixes come in with the package. Do not modify the core component. Add behaviour as a plugin, so an upgrade does not wipe it and does not have to be re-applied inside Defra's source. The rule, the plugins this service already has, and the two temporary upstream patches are in [Maps: the Defra map component](./interactive-map.md#the-defra-map-component).

### GOV.UK Frontend

Pinned in the root `package.json`, and forced onto the Defra map via an override so the app does not ship two copies.

```bash
npm run deps:update-govuk-frontend
```

Then read the [release notes](https://github.com/alphagov/govuk-frontend/releases), smoke-test a page, and run the CI checks. The full steps are [Updating GOV.UK Frontend](./update-govuk-frontend.md). Take minors as they appear. A **major** needs a pass over markup and class names, not just a green install.

Also watch the [Design System updates](https://design-system.service.gov.uk/community/design-system-updates/) and the [component backlog](https://github.com/alphagov/govuk-design-system-backlog). A pattern we have rebuilt by hand should be replaced when the Design System ships it.

### MoJ Design System

`moj-frontend` is **not** a dependency. Two patterns are ports, because the published package pulls in GOV.UK Frontend through a bundler and this app does not bundle its JavaScript:

| Pattern                     | Our copy                                                                                                                                         | Upstream                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Sortable table              | `apps/manage/src/public/javascripts/sortable-table.js`                                                                                           | [MoJ sortable table](https://design-patterns.service.justice.gov.uk/components/sortable-table) |
| Multi-select ("select all") | `apps/manage/src/public/javascripts/consultee-select.js` and the `.moj-multi-select__*` rules in `apps/manage/src/app/sass/govuk-overrides.scss` | [MoJ multi-select](https://design-patterns.service.justice.gov.uk/components/multi-select)     |

The file headers say what was copied and what was deliberately changed. When MoJ publishes a fix (especially an accessibility fix), diff those files against the upstream component and bring the fix across. Do not add the whole `moj-frontend` package to pick up one widget unless the team decides to take on its bundler requirement.

Watch [ministryofjustice/moj-frontend releases](https://github.com/ministryofjustice/moj-frontend/releases).

### PINS core

Header, footer, sessions, security headers, and Entra sign-in come from `@planning-inspectorate/core`. Dependabot bumps it with the production npm group. Read the changelog when the major moves — sign-in and the header markup are the usual breakage. How the package is used is in [Frontend conventions](./frontend-conventions.md#planning-inspectoratecore).

### Overrides

Any restyle of a GOV.UK, MoJ, or vendor component goes in `apps/manage/src/app/sass/govuk-overrides.scss`, so a package upgrade cannot overwrite it. No `!important` in our Sass. After a design-system bump, that file is the one to re-check.

## Practice for an internal government service

This is staff-facing, not a service on GOV.UK. The [Service Standard](https://www.gov.uk/service-manual/service-standard) and the [Technology Code of Practice](https://www.gov.uk/guidance/the-technology-code-of-practice) still apply. The points that bite a team running this service:

| Point                       | What it means here                                                                                                                                                                                                                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Understand users            | Case officers are the users. Change the journey from how they work, not from the database shape. The manual GIS process is the baseline                                                                                                                                                |
| Solve the whole problem     | Search, screen, review, edit, map, and download are one journey. A change that only does half of that needs a reason                                                                                                                                                                   |
| Everyone can use it         | WCAG 2.2 AA, keyboard, and a static map when JavaScript is off. See above                                                                                                                                                                                                              |
| Simple and in plain English | User-facing text in the Nunjucks views and the help page. No internal jargon, no "click here"                                                                                                                                                                                          |
| Secure, privacy by design   | Entra sign-in, least privilege, Key Vault, no secrets in git, no personal data in logs. A new field that stores personal data needs a reason and a retention story                                                                                                                     |
| Open                        | The repo is public and development stays here. Licence, reuse, and what stays unpublished: [Open source](./open-source.md)                                                                                                                                                             |
| Use common components       | GOV.UK Frontend, then MoJ where GOV.UK has no pattern, then `@planning-inspectorate/core` for PINS chrome. Do not start a local design system                                                                                                                                          |
| Reliable                    | Health, alerts, staging-slot deploys, a rollback pipeline. A change to the screening path should have a look at [screening issues](./data/screening-issues.md) and, when the database or the run changes, `npm run load:smoke` ([Quality and monitoring](./quality-and-monitoring.md)) |
| Iterate                     | Small pull requests, linear history, the PR body says what changed, the trade-off, and the risk. [Contributing](../CONTRIBUTING.md)                                                                                                                                                    |

Buying a new product or a new cloud service goes through the organisation's spend controls. Prefer something this stack already has (Azure SQL, Front Door, Entra, blob storage) over a new vendor.

Decisions already taken, and the open questions, are in [Overview](./overview.md#decisions). Add a row there when you change one, rather than leaving it in a pull request.

## What is not done

Owned by the team taking this on, and already written down:

- Uploading a project's shapefile, the remaining rulesets, and the CBOS subscription outside Dev and Test — [Overview: not built yet](./overview.md#not-built-yet)
- The go-live list: visual tests in CI, map-colour sign-off, Prod database sizing, help-page contacts — [Overview: before go-live](./overview.md#before-go-live)
- QA tools and the hidden accessibility-statement link — [Overview: before go-live](./overview.md#before-go-live)
- A formal accessibility audit and a published statement — [ACCESSIBILITY.md](../ACCESSIBILITY.md)
- Real-user monitoring (Web Vitals) is deliberately not built. Raise it with the platform team rather than adding a tracker ad hoc — [Quality and monitoring](./quality-and-monitoring.md)

## A week in the life

1. Triage Dependabot. Merge the green, compatible ones. Split a group if one package breaks it. Follow [Dependency updates](../AGENTS.md#dependency-updates).
2. Glance at GOV.UK Frontend, MoJ Frontend, and `@planning-inspectorate/core` releases. Upgrade GOV.UK Frontend with the script. Port an MoJ fix only when the release notes touch sortable table or multi-select.
3. Check the Azure action-group receivers still match who is on support.
4. If a deploy went out, check `/health` **body** on Dev after the swap, then the later environments.
5. If someone reports a wrong consultee or an empty map, start with the row counts on `/admin/import-reference-data` and [screening issues](./data/screening-issues.md), not with a code change.
