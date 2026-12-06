# BCH Explorer

BCH Explorer is an open-source Bitcoin Cash block explorer, mempool visualizer,
and API maintained by Melroy van den Berg. It powers [bchexplorer.cash](https://bchexplorer.cash)
and is licensed under the [GNU Affero General Public License](./LICENSE).

## Please donate to support BCH Explorer

If BCH Explorer is useful to you, **please make a donation today.** Your support helps me keep the explorer online
and continue developing it.

**Donate BCH** to `bitcoincash:qzqmakefvntudp0fv7sunt5fjxdswlxv2yhezq7pdl` or
choose one of the [other donation options](https://melroy.org/donate.html).

## Installation Methods

- **Docker deployment:** [Docker Compose](./docker/README.md) runs the frontend, backend, and MariaDB.
  Run Bitcoin Cash Node separately and add an Electrum server for address lookups.
- [**Production deployment**](./production/README.md) describes the project's
  infrastructure and configuration.
- **Local development:** [Backend](./backend/README.md) and [frontend](./frontend/README.md) cover local
  development / manual setup.

Alternatively:

- [Umbrel App Store](https://apps.umbrel.com/app/bch-explorer) offers an umbrelOS
  package maintained by LoneStrike Labs. It uses the Bitcoin Cash Node and
  Fulcrum (BCH) apps.

## Development

See the [backend](./backend/README.md), [frontend](./frontend/README.md), and
[Rust add-on](./rust/gbt/README.md) guides for build and test commands.
[GitLab CI](./.gitlab-ci.yml) builds both components and publishes their container
images to the GitLab registry and GHCR for tags in the upstream project.

Help improve translations through [Localazy](https://localazy.com/p/bch-explorer).
