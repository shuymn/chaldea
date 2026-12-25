# AGENTS.md

## Boundaries

- Public repository: never commit private hostnames, LAN topology, local filesystem paths, credentials, or session logs; use generic fixtures in tests, examples, and documentation.
- Single-operator trust model: read operator configuration solely from `~/.config/chaldea/` and never auto-load or execute code, hooks, or configuration from target repositories.

## Tooling and Documentation

- Pin tools via `mise.toml` (`mise.lock`), manage web packages with `pnpm` (`oxlint` and `oxfmt`), and keep `lefthook` checks aligned with CI.
- Write human-facing documentation (`README.md`, `docs/**`) in Japanese with unified standard technical terms, keep `AGENTS.md` in English (`CLAUDE.md` includes `@AGENTS.md`), and use scoped Conventional Commits.
