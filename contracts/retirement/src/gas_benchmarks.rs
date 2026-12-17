extern crate std;

use super::*;
use carbonchain_credit_registry::test_helpers::RegistryHelper;
use soroban_sdk::testutils::{Address as _, EnvTestConfig, Ledger};
use soroban_sdk::{Address, BytesN, Env, String, Vec};

const CPU_LIMIT: u64 = 100_000_000;
const MEMORY_LIMIT: u64 = 40 * 1024 * 1024;
const NORMAL_BUDGET_PERCENT: u64 = 80;
const BATCH_BUDGET_PERCENT: u64 = 70;

fn reset_for_measurement(env: &Env) {
    env.mock_all_auths();
    env.cost_estimate().budget().reset_default();
}

fn assert_budget(name: &str, env: &Env, percent: u64) {
    let budget = env.cost_estimate().budget();
    let cpu = budget.cpu_instruction_cost();
    let memory = budget.memory_bytes_cost();
    let cpu_limit = CPU_LIMIT * percent / 100;
    let memory_limit = MEMORY_LIMIT * percent / 100;

    std::println!(
        "[gas_benchmark] {name}: {cpu} / {CPU_LIMIT} CPU instructions, {memory} / {MEMORY_LIMIT} memory bytes"
    );
    std::println!("{name} cpu_insns={cpu} mem_bytes={memory}");

    assert!(
        cpu < cpu_limit,
        "{name} used {cpu} CPU instructions, exceeding the {percent}% budget of {cpu_limit}"
    );
    assert!(
        memory < memory_limit,
        "{name} used {memory} memory bytes, exceeding the {percent}% budget of {memory_limit}"
    );
}

fn setup() -> (
    Env,
    RetirementClient<'static>,
    RegistryHelper,
    Address,
    Address,
) {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.host().set_invocation_hook(None).unwrap();
    env.cost_estimate().budget().reset_unlimited();
    env.mock_all_auths();
    env.ledger().set_timestamp(1735689600);

    let retirement_id = env.register(Retirement, ());
    let registry = RegistryHelper::deploy(&env);
    let admin = Address::generate(&env);
    let verifier = Address::generate(&env);
    let issuer = Address::generate(&env);
    let retirement_admin = Address::generate(&env);

    registry.initialize(&admin, &retirement_id, 1);
    let nonce = registry.get_nonce(&admin);
    registry.register_verifier(&admin, &verifier, nonce);
    let nonce = registry.get_nonce(&admin);
    registry.register_issuer(&admin, &issuer, nonce);
    let nonce = registry.get_nonce(&admin);
    registry.register_methodology(
        &admin,
        &String::from_str(&env, "VCS"),
        &String::from_str(&env, "Verified Carbon Standard"),
        nonce,
    );

    let client = RetirementClient::new(&env, &retirement_id);
    client.initialize(&retirement_admin, &registry.id);

    (env, client, registry, issuer, verifier)
}

fn create_active_credits(
    env: &Env,
    registry: &RegistryHelper,
    issuer: &Address,
    verifier: &Address,
    count: u32,
) -> Vec<BytesN<32>> {
    let mut credit_ids = Vec::new(env);
    let methodology = String::from_str(env, "VCS");
    let geography = String::from_str(env, "NG");
    let ipfs_hash = String::from_str(env, "bafybei123");

    for index in 0..count {
        let raw_project_id = std::format!("PROJ-{index:03}");
        let project_id = String::from_str(env, &raw_project_id);
        registry.register_project(
            issuer,
            &project_id,
            &String::from_str(env, "Benchmark Project"),
            &String::from_str(env, "Benchmark project"),
            &geography,
        );
        let nonce = registry.get_nonce(issuer);
        let credit_id = registry.submit_credit(
            issuer,
            &project_id,
            2024,
            &methodology,
            &geography,
            1_000_000,
            &ipfs_hash,
            nonce,
        );
        let verifier_nonce = registry.get_nonce(verifier);
        registry.approve_and_mint(verifier, &credit_id, verifier_nonce);
        credit_ids.push_back(credit_id);
    }

    credit_ids
}

#[test]
fn bench_retire() {
    let (env, client, registry, issuer, verifier) = setup();
    let credit_ids = create_active_credits(&env, &registry, &issuer, &verifier, 1);
    let credit_id = credit_ids.get(0).unwrap();
    let nonce = client.get_nonce(&issuer);
    let reason = String::from_str(&env, "benchmark retirement");

    reset_for_measurement(&env);
    let _ = client.retire(
        &issuer,
        &credit_id,
        &1_000_000,
        &reason,
        &None,
        &registry.id,
        &nonce,
    );

    assert_budget("retirement.retire", &env, NORMAL_BUDGET_PERCENT);
}

fn benchmark_batch_retire(count: u32, name: &str) {
    let (env, client, registry, issuer, verifier) = setup();
    let credit_ids = create_active_credits(&env, &registry, &issuer, &verifier, count);
    let mut tonnes = Vec::new(&env);
    for _ in 0..count {
        tonnes.push_back(1_000_000i128);
    }
    let nonce = client.get_nonce(&issuer);
    let reason = String::from_str(&env, "benchmark batch retirement");

    reset_for_measurement(&env);
    let _ = client.batch_retire(
        &issuer,
        &credit_ids,
        &tonnes,
        &reason,
        &None,
        &registry.id,
        &nonce,
    );

    assert_budget(name, &env, BATCH_BUDGET_PERCENT);
}

#[test]
fn bench_batch_retire_five() {
    benchmark_batch_retire(5, "retirement.batch_retire_5");
}

#[test]
fn bench_batch_retire_ten() {
    benchmark_batch_retire(10, "retirement.batch_retire_10");
}
