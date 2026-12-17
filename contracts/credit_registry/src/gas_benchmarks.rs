extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, EnvTestConfig, Ledger};
use soroban_sdk::{Address, BytesN, Env, String, Vec};

const CPU_LIMIT: u64 = 100_000_000;
const MEMORY_LIMIT: u64 = 40 * 1024 * 1024;
const NORMAL_BUDGET_PERCENT: u64 = 80;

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

fn setup() -> (
    Env,
    CreditRegistryClient<'static>,
    Address,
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

    let contract_id = env.register(CreditRegistry, ());
    let client = CreditRegistryClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let verifier = Address::generate(&env);
    let issuer = Address::generate(&env);
    let retirement = Address::generate(&env);

    client.initialize(&admin, &retirement, &1);
    let nonce = client.get_nonce(&admin);
    client.set_min_stake(&admin, &0, &nonce);
    let nonce = client.get_nonce(&admin);
    client.register_verifier(&admin, &verifier, &nonce);
    let nonce = client.get_nonce(&admin);
    client.register_issuer(&admin, &issuer, &nonce);
    let nonce = client.get_nonce(&admin);
    client.register_methodology(
        &admin,
        &String::from_str(&env, "VCS"),
        &String::from_str(&env, "Verified Carbon Standard"),
        &nonce,
    );
    register_project(&env, &client, &admin, "PROJ-001");

    (env, client, admin, verifier, issuer)
}

fn register_project(env: &Env, client: &CreditRegistryClient, admin: &Address, project_id: &str) {
    client.register_project(
        admin,
        &String::from_str(env, project_id),
        &String::from_str(env, "Benchmark Project"),
        &String::from_str(env, "Benchmark project"),
        &String::from_str(env, "NG"),
    );
}

fn submit_credit(
    env: &Env,
    client: &CreditRegistryClient,
    issuer: &Address,
    vintage_year: u32,
) -> BytesN<32> {
    let nonce = client.get_nonce(issuer);
    client.submit_credit(
        issuer,
        &String::from_str(env, "PROJ-001"),
        &vintage_year,
        &String::from_str(env, "VCS"),
        &String::from_str(env, "NG"),
        &1_000_000,
        &String::from_str(env, "bafybei123"),
        &nonce,
    )
}

fn approve_credit(client: &CreditRegistryClient, verifier: &Address, credit_id: &BytesN<32>) {
    let nonce = client.get_nonce(verifier);
    client.approve_and_mint(verifier, credit_id, &nonce);
}

fn submit_and_approve(
    env: &Env,
    client: &CreditRegistryClient,
    issuer: &Address,
    verifier: &Address,
    vintage_year: u32,
) -> BytesN<32> {
    let credit_id = submit_credit(env, client, issuer, vintage_year);
    approve_credit(client, verifier, &credit_id);
    credit_id
}

#[test]
fn bench_submit_credit() {
    let (env, client, _admin, _verifier, issuer) = setup();
    let nonce = client.get_nonce(&issuer);

    reset_for_measurement(&env);
    let _ = client.submit_credit(
        &issuer,
        &String::from_str(&env, "PROJ-001"),
        &2024,
        &String::from_str(&env, "VCS"),
        &String::from_str(&env, "NG"),
        &1_000_000,
        &String::from_str(&env, "bafybei123"),
        &nonce,
    );

    assert_budget("credit_registry.submit_credit", &env);
}

#[test]
fn bench_approve_and_mint() {
    let (env, client, _admin, verifier, issuer) = setup();
    let credit_id = submit_credit(&env, &client, &issuer, 2024);
    let nonce = client.get_nonce(&verifier);

    reset_for_measurement(&env);
    client.approve_and_mint(&verifier, &credit_id, &nonce);

    assert_budget("credit_registry.approve_and_mint", &env);
}

#[test]
fn bench_transfer_credit() {
    let (env, client, _admin, verifier, issuer) = setup();
    let credit_id = submit_and_approve(&env, &client, &issuer, &verifier, 2024);
    let recipient = Address::generate(&env);
    let nonce = client.get_nonce(&issuer);

    reset_for_measurement(&env);
    client.transfer_credit(&issuer, &recipient, &credit_id, &nonce);

    assert_budget("credit_registry.transfer_credit", &env);
}

#[test]
fn bench_split_credit() {
    let (env, client, _admin, verifier, issuer) = setup();
    let credit_id = submit_and_approve(&env, &client, &issuer, &verifier, 2024);
    let nonce = client.get_nonce(&issuer);

    reset_for_measurement(&env);
    let _ = client.split_credit(&issuer, &credit_id, &500_000, &nonce);

    assert_budget("credit_registry.split_credit", &env);
}

#[test]
fn bench_merge_credits() {
    let (env, client, _admin, verifier, issuer) = setup();
    let mut credit_ids = Vec::new(&env);
    for vintage_year in 2021..=2025 {
        credit_ids.push_back(submit_and_approve(
            &env,
            &client,
            &issuer,
            &verifier,
            vintage_year,
        ));
    }

    reset_for_measurement(&env);
    let _ = client.merge_credits(&issuer, &credit_ids);

    assert_budget("credit_registry.merge_credits", &env);
}

#[test]
fn bench_flag_credit() {
    let (env, client, _admin, verifier, issuer) = setup();
    let credit_id = submit_and_approve(&env, &client, &issuer, &verifier, 2024);
    let nonce = client.get_nonce(&verifier);

    reset_for_measurement(&env);
    client.flag_credit(
        &verifier,
        &credit_id,
        &String::from_str(&env, "benchmark flag"),
        &nonce,
    );

    assert_budget("credit_registry.flag_credit", &env);
}

#[test]
fn bench_expire_credit() {
    let (env, client, admin, verifier, issuer) = setup();
    let credit_id = submit_and_approve(&env, &client, &issuer, &verifier, 2024);

    reset_for_measurement(&env);
    client.expire_credit(&admin, &credit_id);

    assert_budget("credit_registry.expire_credit", &env);
}
