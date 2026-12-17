# Contributing

Use Node.js >=22.19. Install with `npm ci --ignore-scripts`, then run `npm test`
and `npm run check:release`. Keep tests offline using mock transports and synthetic
credentials; do not place real WeChat or model-provider secrets in fixtures.

Keep changes scoped. Preserve owner-only authorization, explicit session IDs,
stdin-based model prompts and restricted credential storage. Review crash recovery
and ambiguous message delivery whenever changing inbox or send logic.

Retain upstream MIT notices for code adapted from DSH-IM. Do not commit `dist/`,
`node_modules/`, `workspace/`, logs, `.env` files or state files.

Create a pull request describing the behavior change and the checks you ran.
Opening a pull request grants the project permission to distribute the contribution
under the MIT license in LICENSE.
