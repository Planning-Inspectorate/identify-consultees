# Documentation

How the service works, how to run it and how to change it is documented in Confluence: start at [Identify consultees - Technical handover documentation](https://pins-ds.atlassian.net/wiki/spaces/AS2/pages/2811822082/Identify+consultees+-+Technical+handover+documentation), which has a page for each task.

This folder keeps only the rules that have to be reviewed in the same pull request as the code they govern:

| File | What it rules |
| ---- | ------------- |
| [`maps.md`](./maps.md) | GIS styling for map overlays, static-map rules, and the Defra map component's gotchas |
| [`node-version.md`](./node-version.md) | Where the Node.js version is pinned, and how to move it |
| [`dependency-cooldown.md`](./dependency-cooldown.md) | The 7-day dependency cooldown, and how to take an urgent security fix |
| [`http-and-front-door.md`](./http-and-front-door.md) | HTTP versions between the browser, Front Door and the app |

Elsewhere in the repository: [`config/README.md`](../config/README.md) (changing rulesets, the report and distances), and the READMEs of [the web app](../apps/manage/README.md), [the Python function](../apps/function-python/README.md), [the database package](../packages/database/src/README.md), [the contracts](../contracts/README.md) and [the infrastructure](../infrastructure/README.md).
