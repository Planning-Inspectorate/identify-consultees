# Dependency cooldown

A new version of a dependency is not installed until it has been published for **7 days**. This applies to Dependabot and to anyone running `npm install` in this repository. This page explains why, where it is set, and how to take an urgent security fix without waiting.

## Why

Most npm supply-chain attacks follow the same pattern. An attacker takes over a maintainer's account, or slips a build step into a release, and publishes a malicious version. The registry, security researchers, and the maintainers usually notice within hours or days, and the version is pulled or deprecated. The window of harm is the time between publication and removal.

A 7-day cooldown keeps this service out of that window:

- **A bad release is usually gone before we see it.** A version that was published, found malicious, and unpublished within the week is never offered to us.
- **It covers the slow cases.** Seven days spans a weekend and a bank holiday, when a vendor's security response can be slower.
- **It costs very little.** The service is an internal tool that is not racing for the newest features. Waiting a week for a routine bump carries almost no cost, and the weekly Dependabot rhythm already sits on that scale.
- **It removes the install-script risk for new releases.** `npm install` can run a package's lifecycle scripts, so a poisoned release executes on a developer machine or CI agent as soon as it is installed. The cooldown stops a day-old release from getting that far.
- **It fits the project's rules.** It supports Service Standard point 9 (a secure service that protects privacy) and the Technology Code of Practice's "secure by design" point. See [Handover: keeping it secure](./handover.md#keeping-it-secure).

A cooldown is one defence among several. It does not replace `npm audit`, CodeQL, lockfile review, or reading the changelog. It does not help against a malicious version that stays undetected for longer than a week.

## What is set

| Where                                                 | Setting                                                                    | What it covers                                                                                                                                                                                                                         |
| ----------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`.npmrc`](../.npmrc)                                 | `min-release-age=7`                                                        | npm resolves only versions published more than 7 days ago. This covers `npm install <pkg>`, `npm update`, lockfile regeneration, and `npm audit fix`, for everyone working in the repo and for any CI step that resolves new versions. |
| [`.github/dependabot.yml`](../.github/dependabot.yml) | `cooldown: default-days: 7` on the npm, Terraform, pip, and Docker updates | Dependabot does not open a version-update pull request for a release younger than 7 days.                                                                                                                                              |

`min-release-age` needs npm 11.10 or later. The repository requires Node `^24.22.1` (see [Node.js version](./node-version.md)), which bundles npm 11.19. An older npm ignores the setting without a warning, so [`npm run check-toolchain`](../scripts/check-toolchain.ts) matters here: use the pinned Node.

`npm ci` installs exactly what `package-lock.json` records, so the pipeline is not slowed down by the setting. The cooldown applies when a version is chosen, not when a locked version is installed.

## Taking an urgent security fix

The cooldown is for routine updates. A patch for a vulnerability that affects this service should not wait a week.

- **Dependabot security updates ignore the cooldown.** GitHub opens those pull requests as soon as an advisory is published.
- **A fix inside the window blocks `npm audit fix`.** npm keeps the vulnerable version, warns, and exits non-zero. To take the fix, name the package for one command, or exempt it in `.npmrc` for the duration:

  ```bash
  npm install <package>@<fixed-version> --min-release-age=0
  ```

  ```ini
  min-release-age-exclude[]=<package>
  ```

  Remove the exclusion once the fix is older than 7 days. State in the pull request why the cooldown was bypassed and which advisory it answers.

- **Check the release before taking it early.** Look at the advisory, the package's repository, and who published the version. A rushed fix is exactly when a malicious release looks most plausible.

Do not lower `min-release-age` or set it to `0` for the whole repository to get a routine update through. If an update is blocked and is not a security fix, wait.

## Changing the period

Move the number in `.npmrc` and the `default-days` values in `dependabot.yml` together, so manual installs and Dependabot keep the same window. Update this page and [Handover: keeping it secure](./handover.md#keeping-it-secure) in the same change.
