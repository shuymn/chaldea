# AGENTS.md

## Boundaries

- Public repository: never commit private hostnames, LAN topology, local filesystem paths, credentials, or session logs; use generic fixtures in tests, examples, and documentation.
- Single-operator trust model: read operator configuration solely from `~/.config/chaldea/` and never auto-load or execute code, hooks, or configuration from target repositories.

## Conventions

- Pin toolchain binaries via `mise.toml` (`mise.lock`) and keep `lefthook.yml` checks aligned with CI.
- Keep all repository documentation (`README.md`, `docs/**`, `AGENTS.md`) in English: `README.md` is the overview and entry point, `docs/usage.md` holds operational and configuration reference, `docs/development.md` holds build and maintenance instructions, and `AGENTS.md` stays limited to non-obvious constraints not inferable from code, configuration, or tests.
- Use scoped Conventional Commits.
