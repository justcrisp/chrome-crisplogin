# Contributing

Thanks for your interest in improving CrispLogin.

## Issues are welcome, pull requests are not

Pull requests are not accepted at the moment. Please open an issue to report a bug, ask a question or propose a change. If a change is agreed in an issue, a maintainer will make it.

## Language policy

English is the source of truth for this repository.

- Issues, issue comments and review comments are written in English.
- New code comments, commit messages and documentation are written in English.
- Existing Chinese comments are translated when the surrounding code is changed.
- The Chinese engineering notes in `docs/notes-zh.md` are a reference and may lag behind the code.

## If you are a maintainer

- By contributing you agree your contribution is licensed under **GPL-3.0-only** (see `LICENSE`).
- Every commit must be signed off under the [Developer Certificate of Origin](https://developercertificate.org/):
  `git commit -s`.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/):
  `type(scope): summary` in English, imperative mood, subject ≤ 72 characters.
  Allowed types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `perf`, `build`, `ci`, `revert`.
- Keep one logical change per commit.
- **Never commit real configuration or private data** (`*.config.toml`, `private/`, tokens, cookies, Chrome profiles, build artifacts). Copy `login.config.example.toml` locally if you need a config; CI builds with the example config.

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
Please describe the security impact of a proposed change in the issue, and avoid changes that broaden permissions or send data off-device without discussion first.
