# Node.js version

Azure Pipelines, local development, and the web app image all use **Node.js 24**. The pin is the major version. Patch releases inside 24.x are taken automatically.

Node 24 is [Maintenance LTS](https://github.com/nodejs/Release#release-schedule). It still receives critical fixes until 30 April 2028. Node 26 is the Active LTS. This page is the public version policy: where 24 is set, what that changes, when to move, and how. It does not describe credentials or how the build agents are administered.

The Python function is a different runtime. Its version is in [the function README](../apps/function-python/README.md).

## Where 24 is set

| Place                                                                                            | What it pins                                                                |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `.nvmrc`, `.node-version`, `.tool-versions`                                                      | `24`, so `nvm use` selects the same major locally                           |
| `package.json` `engines.node`                                                                    | `^24.22.1`, the oldest 24.x this repo accepts. Newer 24.x still matches     |
| `package.json` `engines.npm`                                                                     | `>=11`, the npm major that ships with Node 24. npm is not pinned to a patch |
| `.azure/pipelines/pr.yml`, `deploy.yml`, `load-reference-data.yml`, `promote-reference-data.yml` | `nodeVersion: 24` on each Node step                                         |
| `infrastructure/pipelines/terraform-ci-commit.yaml`                                              | `nodeVersion: 24`                                                           |
| `apps/manage/Dockerfile`                                                                         | `node:24-alpine`, the image production runs                                 |

The pipeline parameter has to be a whole major. The shared template runs `nvm use 24`, which is the newest 24.x already on the build agent. That copy can be older than `engines.node`. Each `npm ci` step sources `scripts/ci-use-latest-node.sh 24` first, and that installs a current 24.x when the agent's copy is too old.

`.npmrc` sets `engine-strict=true`. `npm ci` and `npm run check-toolchain` both refuse a Node or npm outside the `engines` ranges. `check-toolchain` reads `package.json`. It does not have its own copy of the version.

Dependabot watches the Dockerfile weekly. Because the tag is `node:24-alpine`, it only opens a pull request when the major changes. That pull request is a Node upgrade, not a routine image bump. Treat it as a toolchain change.

## What the pin changes

Local installs, the pipelines, and the deployed image share one Node major and the npm that comes with it. A lockfile written with a different major can fail `npm ci` in the pipeline. Write lockfile changes with `nvm use` on Node 24.

A 24.x patch needs no repository change. The next image build takes it from `node:24-alpine`. The pipeline takes it through `ci-use-latest-node.sh` when the agent is behind.

The deployed site moves when a new image is built and released. Changing Node on a laptop does not change production.

An exact patch cannot be set in `nodeVersion`. The template only accepts the major. Pinning `24.22.1` in `.nvmrc` or the Dockerfile tag would also drift from that, and every later 24.x release would need another pull request.

## When to change the repository

Change it when one of these is true.

- **The major is moving.** Node 24 reaches end of life on 30 April 2028, or the service is moving to the current Active LTS. Use an even-numbered LTS from the [Node.js release schedule](https://github.com/nodejs/Release#release-schedule). Odd majors are not a long-term support line.
- **A security release cannot be taken on 24.** Read the announcement on the [Node.js security release list](https://nodejs.org/en/blog/vulnerability). When the fix is a newer 24.x, raise the `engines.node` floor and stay on 24. When the fix exists only on a newer major, move the major.
- **Dependabot proposes a new `node:` major.** Treat that pull request as this upgrade. Land the rest of the pin in the same change. Do not merge the image tag on its own.

Leave the repository alone for a routine 24.x release. Do not add an exact Node or npm patch.

## How to move to a new major

Do this in one pull request from current `main`. Run the checks in [CONTRIBUTING.md](../CONTRIBUTING.md) before opening it.

1. Pick the even LTS major from the release schedule, and note the npm major that release bundles. Node 24 bundles npm 11.
2. Change the major in the same pull request, in every row of the table above: the three version files, `engines.node`, `engines.npm` when the bundled npm major changed, the Dockerfile tag and the comment above it, and every `nodeVersion:` and `ci-use-latest-node.sh 24` under `.azure/pipelines/` and `infrastructure/pipelines/`.
3. Update the version comments in `scripts/check-toolchain.ts`, [AGENTS.md](../AGENTS.md), and this page. `engines.node` stays a caret range with a minimum patch, for example `^26.1.0` once that is the oldest release you accept. It does not become an exact version.
4. Install that Node (`nvm install`, then `nvm use`) and run `npm install`, so `package-lock.json` records the new `engines` range. Then `npm run check-toolchain`.
5. Run `npm run check-types`, `npm run lint`, `npm run format-prettier-check`, and `npm test`.
6. Before the first pipeline run, read [the shared nvm install note](https://pins-ds.atlassian.net/wiki/spaces/AS2/pages/2843279453/Dependencies+and+upgrades). A major the agents do not already have can stall the job. Keep `source scripts/ci-use-latest-node.sh <major>` on the `npm ci` steps.

## How to raise the minimum patch, staying on 24

Use this when a 24.x security release should become the oldest Node this repository accepts, and the major stays 24.

1. Set `engines.node` in `package.json` to `^24.<that patch>`. Leave `.nvmrc`, `nodeVersion`, and `node:24-alpine` on 24.
2. On a Node 24 at or above that patch, run `npm install` so the lockfile records the same range, then `npm run check-toolchain`.
3. Open the pull request. When the agent's Node 24 is older than the new floor, `ci-use-latest-node.sh` installs a 24.x that meets it.
