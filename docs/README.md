# CarbonChain Documentation 🌿

## Core
- [Architecture](architecture.md) — System design and data flows
- [Claims Audit](CLAIMS_AUDIT.md) — Evidence audit for issue-linked claims in `IMPLEMENTATION_SUMMARY.md`

## Features
- [Accessibility](features/ACCESSIBILITY.md) — Accessibility conventions across the frontend
- [Anchor Info Discovery](features/ANCHOR_INFO_DISCOVERY.md) — `stellar.toml` parsing and caching
- [Contract Maintenance and Batch Events](features/CONTRACT_MAINTENANCE.md)
- [Domain Validation](features/DOMAIN_VALIDATION.md) — Domain validation for anchors
- [Error Codes](features/ERROR_CODES_REFERENCE.md) — Stable API error codes
- [Logging](features/LOGGING.md) — Logging system
- [Metadata Cache](features/METADATA_CACHE.md) — TTL-based metadata caching
- [Request ID Propagation](features/REQUEST_ID_PROPAGATION.md) — UUID request tracing
- [Retry and Backoff](features/RETRY_BACKOFF.md) — Retry and backoff strategies
- [Routing Strategy](features/ROUTING_STRATEGY.md) — DEX routing strategy
- [SEP-10 Auth](features/SEP10_AUTH.md) — SEP-10 Freighter authentication
- [Status Monitor](features/STATUS_MONITOR.md) — Verifier node health monitoring
- [Transaction State Tracker](features/TRANSACTION_STATE_TRACKER.md) — Credit lifecycle state machine
- [Webhook Monitor](features/WEBHOOK_MONITOR.md) — MRV oracle webhook monitoring

## Contracts
- [Gas Benchmarks](contracts/gas-benchmarks.md) — Contract gas usage baselines
- [State Machine](contracts/state-machine.md) — Soroban state-machine and storage architecture
- [Storage Layout](contracts/storage-layout.md) — Persistent storage keys and value layouts

## Guides
- [Quick Start](../QUICK_START.md)
- [Contributor Setup](guides/CONTRIBUTOR_SETUP.md) — Dev container & local onboarding guide
- [API Playground](guides/API_PLAYGROUND.md) — Swagger UI & API exploration guide
- [Accessibility Developer Guide](guides/A11Y_DEVELOPER_GUIDE.md)
- [Verifier Node and MRV Oracle Handbook](guides/VERIFIER_AND_ORACLE_HANDBOOK.md) — Verifier registration, key management, webhook auth, and telemetry ingestion scripts

## Operations
- [Database Replication](ops/database-replication.md) — PostgreSQL read replica setup
- [Grafana Dashboard](ops/grafana-dashboard.json) — Importable dashboard JSON
- [Redis HA](ops/redis-ha.md) — Redis high-availability setup
- [Secrets Management](ops/secrets-management.md) — Secrets handling for local and production deployments

## Performance
- [API Performance Baseline](performance/baseline.md) — Load-test baselines and CI thresholds

## Compliance
- [Carbon Accounting Primer](compliance/CARBON_ACCOUNTING_PRIMER.md) — Carbon credit taxonomy, Verra/Gold Standard/CDM standards, ICVCM CCPs, and Article 6
