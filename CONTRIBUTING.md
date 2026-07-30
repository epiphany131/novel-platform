# Contributing

Thanks for your interest in the Novel Platform! Here's how you can help.

## Code of Conduct

All contributors must follow our [Code of Conduct](CODE_OF_CONDUCT.md). Be respectful, constructive, and inclusive.

## How to Contribute

### Reporting Bugs

1. Check if the bug has already been reported in [Issues](https://github.com/your-org/novel-platform/issues).
2. If not, open a new issue with:
   - A clear title and description
   - Steps to reproduce
   - Expected vs actual behavior
   - Environment info (Node version, browser, Docker or bare metal)

### Suggesting Features

Open an issue with the label `enhancement`. Describe the use case and why it fits a self-hosted novel platform.

### Submitting Code

1. Fork the repository.
2. Create a branch: `git checkout -b feature/your-feature-name`.
3. Make your changes.
4. Run the tests: `npm test` — all 181 tests must pass.
5. Commit with a clear message (see [Conventional Commits](https://www.conventionalcommits.org/) style preferred).
6. Push and open a Pull Request.

## Development Setup

```bash
git clone <your-fork>
cd novel-platform
npm install
cp .env.example .env   # edit ADMIN_PASSWORD
node server.js          # starts on http://127.0.0.1:3111
```

No build step — edit files in `public/static/` and reload the browser.

## Code Style

- **Backend**: CommonJS (`require`), 2-space indent, single quotes, semicolons.
- **Frontend**: ES modules (`import`), same formatting style.
- **Tests**: `node --test` runner, files in `test/`. Each module should have test coverage.
- **SQL**: Parameterized queries only. No string concatenation.

## Project Structure

See the [README](README.md#目录结构) for the directory layout.

## Testing

```bash
npm test              # full suite — 181 tests
npm run test:watch    # watch mode
```

Add tests for new features. Source-related tests that don't call real external APIs are strongly preferred.

## Pull Request Checklist

- [ ] Tests pass (`npm test`)
- [ ] New code includes tests where applicable
- [ ] Documentation updated (README, DOCKER, etc.) if changing user-facing behavior
- [ ] No new runtime dependencies without discussion
- [ ] Security-sensitive code (auth, fetch, user input) follows existing patterns

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
