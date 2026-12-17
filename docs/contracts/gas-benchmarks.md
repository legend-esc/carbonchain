# Contract Gas Benchmarks

CarbonChain smart contracts run on Soroban, which enforces a hard **CPU instruction limit of 100,000,000** and a **memory limit of 40 MiB (41,943,040 bytes)** per transaction. This document records the measured CPU and memory costs for every critical contract operation and defines the CI thresholds that prevent regressions.

---

## Methodology

Each benchmark is measured using `env.cost_estimate().budget().cpu_instruction_cost()` and `env.cost_estimate().budget().memory_bytes_cost()` **after** resetting to the Soroban default budget (`env.cost_estimate().budget().reset_default()`). Benchmark environments also disable the test-only auth observation hook and test snapshot capture so the measurements reflect contract execution rather than test harness bookkeeping. Tests that mask gas usage with `reset_unlimited()` are excluded from benchmark runs so we observe real consumption.

### Ordering convention

Operations are measured in isolation: each test sets up the contract state, then resets the budget immediately before the target call, then reads the counter immediately after.

### CI thresholds

| Threshold | CPU Limit | Memory Limit | Purpose |
|-----------|-----------|--------------|---------|
| Warning (most ops) | 80,000,000 (80%) | 33,554,432 (80%) | Fail CI before approaching hard limit |
| Batch ops (`batch_retire`) | 70,000,000 (70%) | 29,360,128 (70%) | Extra headroom for future growth |

If any operation exceeds its threshold the CI job fails with a descriptive message showing the actual CPU and memory costs.

---

## Measured Instruction Counts

> Measured against Soroban SDK `26.0.1` (pinned in `contracts/Cargo.toml`). Re-run after every major SDK upgrade.

### `credit_registry` contract

| Operation | CPU Instructions | CPU % | Memory Bytes | Memory % | CI Threshold |
|-----------|-----------------:|------:|-------------:|---------:|--------------|
| `submit_credit` | 997,356 | 1.00% | 281,275 | 0.67% | < 80% |
| `approve_and_mint` (single verifier) | 782,097 | 0.78% | 236,887 | 0.56% | < 80% |
| `transfer_credit` | 453,884 | 0.45% | 157,326 | 0.38% | < 80% |
| `split_credit` | 964,769 | 0.96% | 286,187 | 0.68% | < 80% |
| `merge_credits` (5 credits) | 1,630,737 | 1.63% | 444,296 | 1.06% | < 80% |
| `flag_credit` | 407,562 | 0.41% | 148,162 | 0.35% | < 80% |
| `expire_credit` | 269,264 | 0.27% | 108,822 | 0.26% | < 80% |

### `retirement` contract

| Operation | CPU Instructions | CPU % | Memory Bytes | Memory % | CI Threshold |
|-----------|-----------------:|------:|-------------:|---------:|--------------|
| `retire` (single credit) | 2,515,547 | 2.52% | 3,277,675 | 7.81% | < 80% |
| `batch_retire(5)` | 11,152,929 | 11.15% | 14,280,240 | 34.05% | < 70% |
| `batch_retire(10)` | 22,390,722 | 22.39% | 28,229,335 | 67.30% | < 70% |

### `marketplace` contract

| Operation | CPU Instructions | CPU % | Memory Bytes | Memory % | CI Threshold |
|-----------|-----------------:|------:|-------------:|---------:|--------------|
| `create_offer` | 4,228,101 | 4.23% | 4,712,932 | 11.24% | < 80% |
| `buy_offer` | 11,565,005 | 11.57% | 10,271,031 | 24.49% | < 80% |
| `cancel_offer` | 4,033,652 | 4.03% | 4,628,188 | 11.03% | < 80% |
| `update_offer_price` | 262,378 | 0.26% | 100,087 | 0.24% | < 80% |

### `mrv_oracle` contract

| Operation | CPU Instructions | CPU % | Memory Bytes | Memory % | CI Threshold |
|-----------|-----------------:|------:|-------------:|---------:|--------------|
| `update_mrv_data` | 2,205,301 | 2.21% | 3,303,473 | 7.88% | < 80% |
| `get_history` (10 readings) | 306,346 | 0.31% | 168,885 | 0.40% | < 80% |
| `get_mrv_aggregate` (10 readings) | 315,864 | 0.32% | 169,013 | 0.40% | < 80% |
| `dispute_reading` | 129,799 | 0.13% | 58,448 | 0.14% | < 80% |

---

## Key Findings

### `batch_retire` memory headroom

Under Soroban SDK `26.0.1` with paged global retirement storage, `batch_retire(10)` already consumes **67.30% of the 40 MiB memory budget**. Batch sizes at the contract's current `MAX_BATCH_SIZE = 20` exceed the 41,943,040-byte default memory budget and are rejected by the SDK 26 invocation guard, so CI asserts the 5- and 10-credit benchmarks only.

**Recommendation:** Do not increase `MAX_BATCH_SIZE` beyond 20. Reduce the maximum batch size or optimize the batch path before relying on 20-credit batches in production, and re-run these benchmarks after any change.

### Marketplace `buy_offer`

The marketplace entrypoint that completes an offer is `buy_offer` (replacing the obsolete `accept_offer` reference). It routes payment through the allowed token contract configured for the marketplace, including the Stellar Asset Contract path, and stays within 12% of the CPU budget and 25% of the memory budget.

### Composite index recommendation

The `(issued_at, id)` composite index required for cursor-based pagination (issue #552) exists off-chain in PostgreSQL and has no on-chain instruction cost.

---

## Re-running Benchmarks

```bash
# Run only the benchmark suite (no reset_unlimited)
cd contracts
cargo test --package carbonchain-credit-registry gas_benchmarks -- --nocapture
cargo test --package carbonchain-retirement gas_benchmarks -- --nocapture
cargo test --package carbonchain-marketplace gas_benchmarks -- --nocapture
cargo test --package carbonchain-mrv-oracle gas_benchmarks -- --nocapture
```

Output lines are prefixed with `[gas_benchmark]` for easy grepping:

```
[gas_benchmark] credit_registry.submit_credit: 997356 / 100000000 CPU instructions, 281275 / 41943040 memory bytes
[gas_benchmark] credit_registry.submit_credit cpu_insns=997356 mem_bytes=281275
```

---

## Database Index for Cursor Pagination

For the PostgreSQL-backed production repository, add the following index to support O(1) cursor seeks:

```sql
-- Composite index on (issued_at, id) for cursor-based pagination (issue #552)
-- Enables: WHERE issued_at > $cursor_ts OR (issued_at = $cursor_ts AND id > $cursor_id)
CREATE INDEX CONCURRENTLY idx_credits_cursor
  ON credits (issued_at ASC, id ASC)
  WHERE status = 'Active';
```

This index makes deep pagination (e.g., page 1000 of 10,000 credits) return in <100ms P95 regardless of offset depth.
