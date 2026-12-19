# Contributing to CarbonChain

Thank you for your interest in contributing to CarbonChain! This document provides guidelines and instructions for contributing to this project.

CarbonChain participates in the **Stellar Wave program on Drips** — a monthly, funded open-source contribution sprint. Contributors earn real rewards for merged pull requests. Read the [Stellar Wave section](#stellar-wave-contributions) before picking up an issue.

---

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Getting Started](#getting-started)
- [Development Environment Setup](#development-environment-setup)
- [Running Tests](#running-tests)
- [Code Style Guidelines](#code-style-guidelines)
- [Adding Error Codes](#adding-error-codes)
- [Branch Naming Conventions](#branch-naming-conventions)
- [Pull Request Process](#pull-request-process)
- [Issue and PR Templates](#issue-and-pr-templates)
- [Contract Upgrade Checklist](#contract-upgrade-checklist)
- [Stellar Wave Contributions](#stellar-wave-contributions)
- [Documentation](#documentation)

---

## Code of Conduct

By participating in this project, you agree to abide by our Code of Conduct. Please be respectful and constructive in all interactions. Contributors who engage in harassment, bad-faith submissions, or manipulation of the Wave rewards system will be permanently removed from the program.

---

## Getting Started

1. Fork the repository on GitHub
2. Clone your fork locally:

```bash
git clone https://github.com/legend-esc/carbonchain.git
cd carbonchain
```

3. Add upstream remote:

```bash
git remote add upstream https://github.com/legend-esc/carbonchain.git
```

4. Create a feature branch (see [Branch Naming Conventions](#branch-naming-conventions))

---

## Development Environment Setup

### Rust + Soroban Toolchain

CarbonChain smart contracts are built using Rust 1.91.0 (the version pinned in CI) and the Soroban SDK for Stellar.

Install Rust:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source $HOME/.cargo/env
rustup toolchain install 1.91.0
rustup default 1.91.0
```

Install Stellar CLI:

```bash
cargo install --locked stellar-cli@26.1.0 --features opt
```

Add the WASM target used by the contract build:

```bash
rustup target add wasm32v1-none
```

Verify installation:

```bash
rustc --version    # 1.91.0
stellar --version  # 26.1.0
```

---

### Node.js for API and Frontend

Both the NestJS API and Angular frontend run on Node.js 20 (the version pinned in CI); Node.js 20 LTS or newer is supported.

Install Node.js via nvm (recommended):

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.0/install.sh | bash
nvm install 20
nvm use 20
```

Install API dependencies (`--legacy-peer-deps` is required, matching CI):

```bash
cd api
npm install --legacy-peer-deps
```

Install frontend dependencies:

```bash
cd frontend
npm install --legacy-peer-deps
```

Install Angular CLI globally:

```bash
npm install -g @angular/cli
```

Verify installation:

```bash
node --version
npm --version
ng version
```

---

### Local Services

Start PostgreSQL via Docker:

```bash
docker compose up -d postgres
```

Run database migrations:

```bash
cd api && npm run migration:run
```

---

### Environment Variables

```bash
cp api/.env.example api/.env
cp frontend/src/environments/environment.example.ts \
   frontend/src/environments/environment.ts
```

Fill in your Stellar testnet keypair and other values. See `README.md` for the full variable reference.

---

### Deploy Contracts to Testnet

```bash
cd scripts
./deploy-testnet.sh
```

This funds a testnet account, compiles all four Soroban contracts, deploys them, and writes contract IDs to `scripts/contract-ids.testnet.json`.

---

### Environment Diagnostics

Verify each toolchain is available before continuing:

```bash
rustc --version                                      # 1.91.0
rustup target list --installed | grep wasm32v1-none
stellar --version                                    # 26.1.0
node --version                                       # v20+
docker compose version
```

If a command is missing, revisit the matching section above.

---

## Running Tests

### Rust (Soroban contracts)

```bash
# Run all contract tests
cargo test

# Run with verbose output
cargo test --verbose

# Run a specific contract's tests
cargo test -p credit_registry

# Run tests with stdout
cargo test -- --nocapture

# Run cross-platform path tests
cargo test cross_platform
```

### NestJS API

```bash
cd api

# Unit tests
npm run test

# Integration / e2e tests
npm run test:e2e

# Coverage report
npm run test:cov
```

### Angular Frontend

```bash
cd frontend

# Unit tests (Vitest, watch mode)
npm test

# Unit tests, single run with coverage (matches CI)
npm run test:ci

# End-to-end tests (Playwright)
npm run test:e2e
```

### Configuration Validation

`api/.env` is validated against a Joi schema at startup (`api/src/env-validation.ts`), so a misconfigured environment fails fast with a descriptive error. See the [Environment Variables](#environment-variables) section and `README.md` for the full variable reference.

---

## Code Style Guidelines

### Rust

Format your code with rustfmt before every commit — this is enforced by CI (`cargo fmt --all -- --check`):

```bash
cd contracts && cargo fmt --all
```

Project style is configured in `contracts/rustfmt.toml` (100-char line width, 2021 edition, grouped imports). CI will fail if any contract is not formatted.

Lint with clippy — **zero warnings are allowed** (`-D warnings` is enforced by CI):

```bash
cd contracts && cargo clippy --all-targets -- -D warnings
```

Fix all warnings before opening a PR. Do not use `#[allow(...)]` to silence a warning without a documented reason in a comment on the same line.

- Add doc comments (`///`) for all public contract functions
- Use the `CarbonChainError` type for all error handling (see `docs/features/ERROR_CODES_REFERENCE.md`)
- Stable error codes 100–120 must not be changed — add new codes above 120 only

### NestJS (TypeScript)

Lint and format are enforced by CI. Run these before every commit:

```bash
cd api
npm run lint          # ESLint check (no auto-fix)
npm run format:check  # Prettier check (no auto-fix)
```

To auto-fix locally:

```bash
cd api
npm run lint:fix  # ESLint with --fix
npm run format    # Prettier with --write
```

Type check:

```bash
cd api
npx tsc --noEmit
```

- Use NestJS decorators consistently — no raw Express patterns
- All Stellar interactions go through `StellarService` — never call the SDK directly from controllers
- Inject dependencies via constructor injection, not property injection
- DTOs must use `class-validator` decorators for all request bodies

### Angular (TypeScript)

Lint and format are enforced by CI. Run these before every commit:

```bash
cd frontend
npm run lint          # Angular ESLint via ng lint (eslint.config.mjs)
npm run format:check  # Prettier check (no auto-fix)
```

To auto-fix locally:

```bash
cd frontend
npx prettier --write "src/**/*.ts" "src/**/*.html" "src/*.html"
```

Type check:

```bash
cd frontend
npx tsc --noEmit
```

- Use standalone components (Angular 17+) — no NgModules for new components
- Use Angular Signals for local state — avoid direct `BehaviorSubject` patterns where signals suffice
- All HTTP calls go through `ApiService` — never use `HttpClient` directly in components
- All wallet interactions go through `StellarWalletService`
- No `console.log`, `console.debug`, or `console.info` in production code — the `no-console` ESLint rule disallows them. `console.error` and `console.warn` are still permitted for error reporting. Debug logging must be removed before opening a PR.

### General Guidelines

- Write clear, descriptive commit messages (see commit format below)
- Keep commits focused and atomic — one logical change per commit
- Add tests for all new functionality before submitting a PR
- Update relevant documentation in `docs/` alongside code changes
- Follow existing patterns in the codebase before introducing new ones

---

## Commit Message Conventions

CarbonChain enforces the [Conventional Commits](https://www.conventionalcommits.org/) specification. Commit messages are validated automatically by a `commit-msg` git hook (husky + commitlint) and drive automated `CHANGELOG.md` generation via [release-please](https://github.com/googleapis/release-please).

### Format

```
<type>(<optional scope>): <short description>

[optional body]

[optional footer(s)]
```

### Types

| Type | When to use |
|---|---|
| `feat` | A new feature (triggers a minor version bump) |
| `fix` | A bug fix (triggers a patch version bump) |
| `docs` | Documentation changes only |
| `refactor` | Code change that neither fixes a bug nor adds a feature |
| `test` | Adding or updating tests |
| `chore` | Maintenance, dependency updates, tooling |
| `perf` | Performance improvement |
| `ci` | CI/CD configuration changes |

A `!` after the type (e.g. `feat!:`) or a `BREAKING CHANGE:` footer triggers a **major** version bump.

### Examples

```bash
feat(credit-registry): add vintage year expiry
fix(retirement): prevent double-retirement of same credit
docs: update API reference for submit_credit
chore: bump stellar-sdk to 15.1.0
feat!: rename submit_credit nonce parameter
```

### Setup

The hook is installed automatically when you run `npm install` at the repo root (husky `prepare` script). No manual setup needed.

```bash
# From repo root
npm install
```

---

## Branch Naming Conventions

Use descriptive branch names with the following prefixes:

| Prefix | Use for |
|---|---|
| `feature/` | New features |
| `fix/` | Bug fixes |
| `docs/` | Documentation updates |
| `refactor/` | Code refactoring without behavior change |
| `test/` | Test additions or modifications |
| `chore/` | Maintenance, dependency updates |
| `contract/` | Soroban contract changes specifically |

**Examples:**

```
feature/retirement-certificate-pdf
fix/verifier-multisig-edge-case
contract/mrv-oracle-threshold-config
docs/update-api-spec
test/credit-registry-integration
```

---

## Pull Request Process

1. Update your branch with the latest upstream changes:

```bash
git fetch upstream
git rebase upstream/main
```

2. Ensure all tests pass:

```bash
# Contracts
cargo test

# API
cd api && npm run test && npm run test:e2e

# Frontend
cd frontend && npm run test:ci
```

3. Run all linters:

```bash
# Contracts
cargo fmt
cargo clippy -- -D warnings

# API
cd api && npm run lint && npm run format

# Frontend
cd frontend && ng lint
```

4. Commit your changes using conventional commit format:

```bash
git add .
git commit -m "feat(retirement): add PDF certificate generation"
```

Commit types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`, `perf` (enforced by commitlint using `@commitlint/config-conventional`)

5. Push to your fork:

```bash
git push origin feature/your-feature-name
```

6. Open a Pull Request on GitHub against `main` and fill out the PR template.

### PR Review Process

- All PRs require at least one maintainer approval before merge
- Address review feedback within 48 hours (especially during a Wave window)
- Keep PRs focused — one feature or fix per PR
- Update `docs/` and `CHANGELOG.md` if your change affects public behavior
- All CI checks (tests, lint, contract build) must pass before merge

---

## Branch Protection Rules

The `main` branch is protected to ensure code quality and project stability. All pull requests must comply with the following requirements before they can be merged.

### Required Status Checks

All of the following CI checks must pass before a PR can be merged:

| Check | Purpose |
|---|---|
| `contracts-test` | Rust contract test suite (runs `cargo test` on all Soroban contracts) |
| `api-lint` | TypeScript linting for the NestJS API (runs `npm run lint`) |
| `api-test` | NestJS unit and integration tests (runs `npm run test` and `npm run test:e2e`) |
| `api-type-check` | TypeScript type checking for the NestJS API (runs `npm run type-check`) |
| `frontend-lint` | Angular linting (runs `ng lint`) |
| `frontend-test` | Angular unit tests (runs `ng test --watch=false`) |

Failing checks indicate bugs, style violations, or missing tests. Address all failures before requesting review.

### Direct Pushes to `main` Are Blocked

All changes to `main` **must** go through a pull request. Direct pushes to `main` are blocked at the repository level. This ensures:

- Every change is reviewed and tested
- CI checks run on all code before merge
- A clear record of all changes exists in PR history

### Minimum Review Requirement

Each PR requires **at least one approval** from a maintainer or code owner before merge. Reviewers will check:

- Code quality and adherence to style guidelines
- Test coverage for new functionality
- Documentation updates
- Compliance with security best practices
- Alignment with project architecture and patterns

### Bypassing Protections

Maintainers can force-merge a PR in exceptional cases (e.g., critical security fixes, broken main branch recovery). These bypasses are logged and should be extremely rare.

---

## Issue and PR Templates

### Issue Template

When creating an issue, please include:

- **Description:** Clear description of the bug or feature request
- **Steps to Reproduce:** For bugs, numbered steps to reproduce
- **Expected Behavior:** What should happen
- **Actual Behavior:** What actually happens
- **Environment:** OS, Rust version, Node version, browser (if frontend)
- **Contract / Layer:** Which layer is affected (contracts / api / frontend)
- **Screenshots:** If applicable

### PR Template

When creating a PR, please include:

- **Description:** What does this PR do and why?
- **Related Issues:** Link to related issues (e.g., `Closes #42`)
- **Type of Change:** Bug fix · Feature · Contract change · Documentation · Refactor
- **Layer(s) Affected:** Contracts · API · Frontend · Shared · Scripts
- **Testing:** How was this tested? Testnet tx hashes if applicable

**Checklist:**

- [ ] Tests added or updated
- [ ] Documentation updated
- [ ] Rust: `cargo fmt` and `cargo clippy` pass
- [ ] API: `npm run lint`, `npm run format:check`, and `npm run test` pass
- [ ] Frontend: `npm run lint`, `npm run format:check`, and `ng test` pass
- [ ] No secrets or private keys committed
- [ ] `CHANGELOG.md` updated if this is a user-facing change
---

## Adding Error Codes

CarbonChain smart contracts use stable numeric error codes. These codes are safe to use in API clients and monitoring because they never change across contract upgrades.

### Numbering Scheme

Codes are allocated by range per contract:

| Range | Contract |
|-------|----------|
| 100–132 | Credit Registry |
| 200–210 | Retirement |
| 300–316 | Marketplace |
| 400–412 | MRV Oracle |

When adding a new error code, pick the **next available number** within the contract's range. Code ranges are non-overlapping (100–132, 200–210, 300–316, 400–412); once a range is exhausted, expand upward while preserving the gap between contracts.

### Steps

1. **Pick the next code** — find the highest code in the contract's range from `docs/features/ERROR_CODES_REFERENCE.md`, then increment by one.
2. **Add the variant** — define the new error variant in the contract's error enum (e.g. `contracts/credit_registry/src/lib.rs`).
3. **Update the reference doc** — add a new row to the contract's table in `docs/features/ERROR_CODES_REFERENCE.md` with the code, name, and description.
4. **Emits / usage** — annotate the contract function that returns the new error (in the function's doc comment and in any API docs).
5. **Test coverage** — add a test that asserts the new error is returned in the expected scenario.

---

## Contract Upgrade Checklist

Before deploying updates or modifications to any Soroban smart contracts on CarbonChain, contributors and maintainers must strictly follow this upgrade checklist.

### Pre-Upgrade Verification

1. **Migration Test on Testnet**:
   - Deploy the new contract WASM to the Stellar Testnet.
   - Run the full migration script against existing testnet contract state containing realistic data (e.g., active credits, retirements, and offer states).
   - Validate that all post-migration queries match expected state and that no historical entries are corrupted or inaccessible.

2. **Storage Layout Verification**:
   - Ensure complete backward compatibility of Soroban storage data keys (`DataKey` enum).
   - Verify that existing storage enum discriminants and field order remain unchanged; new keys must be appended or namespaced.
   - Run storage layout diff tests ensuring existing persistent and temporary ledger entries deserialize cleanly into new schema structs.

3. **Event Schema Compatibility**:
   - Validate that contract events (`env.events().publish(...)`) maintain consistent topic structures.
   - Ensure external indexers (such as the CarbonChain NestJS API event listeners) can consume both pre-upgrade and post-upgrade event payloads without deserialization failures.
   - Document any new event topics or schema versions in `docs/features/`.

### Upgrade Verification

1. **WASM Hash Verification**:
   - Compute the SHA-256 hash of the new contract WASM and compare it against the hash recorded in the migration script / release manifest.
   - Confirm the deployed WASM hash matches the hash reviewed and approved in the PR.
   - Only deploy a WASM built from a clean, approved tree; the build must be reproducible.

2. **Admin Nonce Freshness**:
   - Verify the current admin nonce is fresh and matches the expected value before executing the upgrade or admin transfer.
   - Ensure no pending admin transfer (`propose_admin`) is outstanding unless the upgrade explicitly includes the admin acceptance step.
   - Confirm replay protection (`InvalidNonce`) is intact and enforced by the new contract.

3. **Migration Execution Order**:
   - Run migration scripts in the correct dependency order (`credit_registry` → `retirement` → `marketplace` → `mrv_oracle`).
   - Record each migration transaction hash and block number in the upgrade log.
   - Do not proceed to the next contract until the previous migration's post-state checks pass.

### Post-Upgrade Verification

1. **Event Emission Verification**:
   - Confirm all upgrade-related events are emitted (e.g., `ContractUpgraded`, `AdminTransferred`) with the correct topics and payloads.
   - Verify event listeners in the NestJS API consume the post-upgrade event schema without errors.

2. **State Consistency Checks**:
   - Run storage state consistency checks confirming credit balances, retirements, offers, and MRV readings match pre-upgrade values.
   - Validate all storage entries deserialize cleanly into the new schema structs with no data loss.
   - Confirm no storage entries are orphaned or inaccessible after migration.

3. **Rollback Plan**:
   - Document and test a rollback procedure before executing the upgrade on mainnet.
   - Retain the previous WASM hash and pre-upgrade storage snapshot for fast restoration.
   - Define the rollback trigger conditions and the maintainer(s) authorized to initiate rollback.

### Required Approvals

- **2+ maintainer approvals** are required before any contract upgrade PR can be merged.
- A **security review** is mandatory for any upgrade that changes contract logic (not just storage or event additions).
- All CI checks (tests, lint, contract build) must pass before merge.

---

### Existing Documentation

| File | Purpose |
|---|---|
| `README.md` | Main project documentation and quick start |
| `docs/architecture.md` | Full system architecture and design decisions |
| `QUICK_START.md` | Quick reference with examples |
| `CHANGELOG.md` | Version history |
| `docs/features/ERROR_CODES_REFERENCE.md` | Stable API error codes |
| `docs/features/SEP10_AUTH.md` | SEP-10 authentication |
| `docs/features/TRANSACTION_STATE_TRACKER.md` | Credit lifecycle state machine |

See `docs/README.md` for the complete documentation index.

### Writing Documentation

- Use clear, concise language — write for a developer seeing this for the first time
- Include working code examples for every feature documented
- Keep documentation in sync with code — a PR that changes behavior must update the relevant doc
- Use Markdown formatting consistently with the existing docs style
- For contract functions, document parameters, return values, error codes, and side effects

---

## Questions or Issues?

If you have questions or encounter issues:

- Check the `docs/` documentation files
- Review the Swagger UI at `http://localhost:3000/api/docs`
- Examine the test cases in `contracts/*/src/lib.rs`
- Search existing GitHub issues
- Open a new issue if your question is not already answered

---

Thank you for contributing to CarbonChain!

> Repository: [https://github.com/legend-esc/carbonchain.git](https://github.com/legend-esc/carbonchain.git)
