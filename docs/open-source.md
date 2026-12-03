# [Move to Confluence] Open source

This repository is the public source of Identify consultees, and development continues here. The [Service Manual guidance on making source code open and reusable](https://www.gov.uk/service-manual/technology/making-source-code-open-and-reusable) is the standard this page follows.

## Who owns it, and how to reuse it

The code is Crown copyright, held by the Planning Inspectorate, and published under the [MIT licence](../LICENSE). Anyone may use, copy, and change it. Keep the copyright and permission notice with any substantial copy.

The root `package.json` is `"private": true`. This service is not published to the npm registry, so reuse is by copying or forking the repository. Running it as a service needs the Planning Inspectorate's Azure, Entra, and data, which are not in this repository. Open a GitHub issue before building on it for another service.

`package.json` `version` is not a release number. What is deployed is the commit from `main`, recorded as `GIT_SHA`. Security fixes land on `main` and are released from there. Older tags are not patched — see [SECURITY.md](../SECURITY.md). A library extracted from this repo later would use [Semantic Versioning](https://semver.org/).

## What is published

The application, tests, Terraform, pipeline definitions, and the [`config/`](../config/README.md) rules are in this repository. So is the security-enforcing code: Entra sign-in, session handling, security headers, and the Front Door rules. The keys those controls use stay private.

Dependency versions are published in the lockfiles. That makes an outdated dependency easier to spot, so the patch plan is part of running the service: Dependabot, `npm audit`, and CodeQL, written up in [Handover: keeping it secure](./handover.md#keeping-it-secure).

## What stays out of the repository

- **Secret keys and credentials.** They live in Key Vault and are injected as app settings. `.env` is gitignored. The committed `.env.example` files hold local placeholders, including the local Docker SQL password. Production secrets are not in them. Rotation is in the [runbook](./runbook.md#rotating-secrets).
- **Personal data and production extracts.** Case boundaries, consultee records, and screenshots of real cases stay in the environment they belong to.
- **Policy that has not been announced.** Code for that kind of policy stays closed until the policy is public, and is then added here. This service has no second, private copy of the codebase.

A pull request is the check. The diff must contain nothing from that list, including in comments, fixtures, and commit messages.

## Working in the open

[CONTRIBUTING.md](../CONTRIBUTING.md) is how to make a change. Commit subjects use Conventional Commits, and the body says why. The pull request template asks for what changed, the trade-off, and the risk.

Questions and reuse requests go on the public issue list. A vulnerability does not: report it through [SECURITY.md](../SECURITY.md), prepare the fix, and agree any public write-up with the team before it goes out. A public commit should not be the first place an exploit is explained.

Comments and commit messages stay suitable for a public repository. Review a change for secrets, personal data, and inappropriate content before it merges.
