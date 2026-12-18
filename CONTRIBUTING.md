# Contributing

Thanks for your interest in improving CrispLogin.

## Ground rules

- By contributing you agree your contribution is licensed under **GPL-3.0-only** (see `LICENSE`).
- Every commit must be signed off under the [Developer Certificate of Origin](https://developercertificate.org/):
  `git commit -s`.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/):
  `type(scope): summary` in English, imperative mood, subject ≤ 72 characters.
  Allowed types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `perf`, `build`, `ci`, `revert`.
- Keep one logical change per commit / PR.
- **Never include real configuration or private data** (`*.config.toml`, `private/`, tokens, cookies, Chrome profiles, build artifacts). Copy `login.config.example.toml` locally if you need a config; CI builds with the example config.
- PRs are squash-merged; the PR title becomes the commit subject, so make the title a valid Conventional Commit.

## Local development

```bash
cp login.config.example.toml private/login.config.toml   # optional; example values are enough for tests
npm ci
npm run check
npm run test:config
npm test
CRISP_PUBLIC=1 npm run build:public:check
```

## Security

CrispLogin requests powerful browser permissions (cookies, proxy, `<all_urls>`).
Please describe the security impact of your change in the PR, and avoid changes that
broaden permissions or send data off-device without discussion first.
