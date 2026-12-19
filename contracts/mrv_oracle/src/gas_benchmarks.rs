extern crate std;

use super::*;
use carbonchain_credit_registry::test_helpers::RegistryHelper;
use soroban_sdk::testutils::{Address as _, EnvTestConfig, Ledger};
use soroban_sdk::{Address, Env, String};

const CPU_LIMIT: u64 = 100_000_000;
const MEMORY_LIMIT: u64 = 40 * 1024 * 1024;
const NORMAL_BUDGET_PERCENT: u64 = 80;
const LEDGER_TIMESTAMP: u64 = 1735689600;

fn reset_for_measurement(env: &Env) {
    env.mock_all_auths();
    env.cost_estimate().budget().reset_default();
}

fn assert_budget(name: &str, env: &Env) {
    let budget = env.cost_estimate().budget();
    let cpu = budget.cpu_instruction_cost();
    let memory = budget.memory_bytes_cost();
    let cpu_limit = CPU_LIMIT * NORMAL_BUDGET_PERCENT / 100;
    let memory_limit = MEMORY_LIMIT * NORMAL_BUDGET_PERCENT / 100;

    std::println!(
        "[gas_benchmark] {name}: {cpu} / {CPU_LIMIT} CPU instructions, {memory} / {MEMORY_LIMIT} memory bytes"
    );
    std::println!("{name} cpu_insns={cpu} mem_bytes={memory}");

    assert!(
        cpu < cpu_limit,
        "{name} used {cpu} CPU instructions, exceeding the {NORMAL_BUDGET_PERCENT}% budget of {cpu_limit}"
    );
    assert!(
        memory < memory_limit,
        "{name} used {memory} memory bytes, exceeding the {NORMAL_BUDGET_PERCENT}% budget of {memory_limit}"
    );
}

fn setup() -> (Env, MrvOracleClient<'static>, Address, Address, Address) {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.host().set_invocation_hook(None).unwrap();
    env.cost_estimate().budget().reset_unlimited();
    env.mock_all_auths();
    env.ledger().set_timestamp(LEDGER_TIMESTAMP);

    let registry = RegistryHelper::deploy(&env);
    let registry_id = registry.id.clone();
    let registry_admin = Address::generate(&env);
    let verifier = Address::generate(&env);
    let issuer = Address::generate(&env);
    let retirement = Address::generate(&env);

    registry.initialize(&registry_admin, &retirement, 1);
    let nonce = registry.get_nonce(&registry_admin);
    registry.register_verifier(&registry_admin, &verifier, nonce);
    let nonce = registry.get_nonce(&registry_admin);
    registry.register_issuer(&registry_admin, &issuer, nonce);
    let nonce = registry.get_nonce(&registry_admin);
    registry.register_methodology(
        &registry_admin,
        &String::from_str(&env, "VCS"),
        &String::from_str(&env, "Verified Carbon Standard"),
        nonce,
    );
    registry.register_project(
        &registry_admin,
        &String::from_str(&env, "PROJ-001"),
        &String::from_str(&env, "Benchmark Project"),
        &String::from_str(&env, "Benchmark project"),
        &String::from_str(&env, "NG"),
    );
    let issuer_nonce = registry.get_nonce(&issuer);
    let credit_id = registry.submit_credit(
        &issuer,
        &String::from_str(&env, "PROJ-001"),
        2024,
        &String::from_str(&env, "VCS"),
        &String::from_str(&env, "NG"),
        1_000_000,
        &String::from_str(&env, "bafybei123"),
        issuer_nonce,
    );
    let verifier_nonce = registry.get_nonce(&verifier);
    registry.approve_and_mint(&verifier, &credit_id, verifier_nonce);

    let oracle_contract_id = env.register(MrvOracle, ());
    let client = MrvOracleClient::new(&env, &oracle_contract_id);
    let admin = Address::generate(&env);
    let oracle = Address::generate(&env);

    client.initialize(&admin);
    let nonce = client.get_nonce(&admin);
    client.set_trusted_registry(&admin, &registry_id, &nonce);
    let nonce = client.get_nonce(&admin);
    client.register_oracle(&admin, &oracle, &nonce);

    (env, client, registry_id, oracle, admin)
}

fn record_readings(
    env: &Env,
    client: &MrvOracleClient,
    registry_id: &Address,
    oracle: &Address,
    count: u32,
) {
    let project_id = String::from_str(env, "PROJ-001");
    for _ in 0..count {
        let nonce = client.get_nonce(oracle);
        client.update_mrv_data(
            oracle,
            &project_id,
            &1_000_000,
            &LEDGER_TIMESTAMP,
            registry_id,
            &nonce,
        );
    }
}

#[test]
fn bench_update_mrv_data() {
    let (env, client, registry_id, oracle, _admin) = setup();
    record_readings(&env, &client, &registry_id, &oracle, 5);
    let project_id = String::from_str(&env, "PROJ-001");
    let nonce = client.get_nonce(&oracle);

    reset_for_measurement(&env);
    client.update_mrv_data(
        &oracle,
        &project_id,
        &1_000_000,
        &LEDGER_TIMESTAMP,
        &registry_id,
        &nonce,
    );

    assert_budget("mrv_oracle.update_mrv_data", &env);
}

#[test]
fn bench_get_history() {
    let (env, client, registry_id, oracle, _admin) = setup();
    record_readings(&env, &client, &registry_id, &oracle, 10);
    let project_id = String::from_str(&env, "PROJ-001");

    reset_for_measurement(&env);
    let history = client.get_history(&project_id);
    assert_eq!(history.len(), 10);

    assert_budget("mrv_oracle.get_history", &env);
}

#[test]
fn bench_get_mrv_aggregate() {
    let (env, client, registry_id, oracle, _admin) = setup();
    record_readings(&env, &client, &registry_id, &oracle, 10);
    let project_id = String::from_str(&env, "PROJ-001");

    reset_for_measurement(&env);
    let _ = client.get_mrv_aggregate(&project_id, &0, &LEDGER_TIMESTAMP);

    assert_budget("mrv_oracle.get_mrv_aggregate", &env);
}

#[test]
fn bench_dispute_reading() {
    let (env, client, registry_id, oracle, admin) = setup();
    record_readings(&env, &client, &registry_id, &oracle, 1);
    let project_id = String::from_str(&env, "PROJ-001");
    let reason = String::from_str(&env, "benchmark dispute");

    reset_for_measurement(&env);
    client.dispute_reading(&admin, &project_id, &LEDGER_TIMESTAMP, &reason);

    assert_budget("mrv_oracle.dispute_reading", &env);
}
