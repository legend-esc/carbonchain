extern crate std;

use super::*;
use carbonchain_credit_registry::test_helpers::RegistryHelper;
use soroban_sdk::contract;
use soroban_sdk::contractimpl;
use soroban_sdk::testutils::{Address as _, EnvTestConfig, Ledger};
use soroban_sdk::{Address, BytesN, Env, String};

const CPU_LIMIT: u64 = 100_000_000;
const MEMORY_LIMIT: u64 = 40 * 1024 * 1024;
const NORMAL_BUDGET_PERCENT: u64 = 80;
const OFFER_PRICE: i128 = 10_000_000;

fn reset_for_measurement(env: &Env) {
    env.mock_all_auths();
    env.cost_estimate().budget().reset_default();
}

mod token_mock {
    use super::*;

    #[contract]
    pub struct BenchmarkToken;

    #[contractimpl]
    impl BenchmarkToken {
        pub fn set_balance(env: Env, address: Address, amount: i128) {
            env.storage().persistent().set(&address, &amount);
        }

        pub fn balance(env: Env, address: Address) -> i128 {
            env.storage().persistent().get(&address).unwrap_or(0)
        }

        pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
            let from_balance: i128 = env.storage().persistent().get(&from).unwrap_or(0);
            if from_balance < amount {
                panic!("insufficient balance");
            }
            let to_balance: i128 = env.storage().persistent().get(&to).unwrap_or(0);
            env.storage()
                .persistent()
                .set(&from, &(from_balance - amount));
            env.storage().persistent().set(&to, &(to_balance + amount));
        }
    }
}

use token_mock::{BenchmarkToken, BenchmarkTokenClient};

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
    MarketplaceClient<'static>,
    RegistryHelper,
    BytesN<32>,
    Address,
    BenchmarkTokenClient<'static>,
) {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.host().set_invocation_hook(None).unwrap();
    env.cost_estimate().budget().reset_unlimited();
    env.mock_all_auths();
    env.ledger().set_timestamp(1735689600);

    let registry = RegistryHelper::deploy(&env);
    let admin = Address::generate(&env);
    let verifier = Address::generate(&env);
    let issuer = Address::generate(&env);
    let retirement = Address::generate(&env);

    registry.initialize(&admin, &retirement, 1);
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
    registry.register_project(
        &admin,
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

    let token_id = env.register(BenchmarkToken, ());
    let token = BenchmarkTokenClient::new(&env, &token_id);

    let marketplace_id = env.register(Marketplace, ());
    let client = MarketplaceClient::new(&env, &marketplace_id);
    let marketplace_admin = Address::generate(&env);
    client.initialize(&marketplace_admin, &0, &registry.id, &token.address);

    let seller = Address::generate(&env);
    let transfer_nonce = registry.get_nonce(&issuer);
    registry.transfer_credit(&issuer, &seller, &credit_id, transfer_nonce);

    (env, client, registry, credit_id, seller, token)
}

fn create_offer(
    client: &MarketplaceClient,
    seller: &Address,
    credit_id: &BytesN<32>,
    registry_id: &Address,
) -> u64 {
    let nonce = client.get_nonce(seller);
    client.create_offer(
        seller,
        credit_id,
        &OFFER_PRICE,
        &500_000,
        registry_id,
        &None,
        &nonce,
    )
}

#[test]
fn bench_create_offer() {
    let (env, client, registry, credit_id, seller, _token) = setup();
    let nonce = client.get_nonce(&seller);

    reset_for_measurement(&env);
    let _ = client.create_offer(
        &seller,
        &credit_id,
        &OFFER_PRICE,
        &500_000,
        &registry.id,
        &None,
        &nonce,
    );

    assert_budget("marketplace.create_offer", &env);
}

#[test]
fn bench_buy_offer() {
    let (env, client, registry, credit_id, seller, token) = setup();
    let offer_id = create_offer(&client, &seller, &credit_id, &registry.id);
    let buyer = Address::generate(&env);
    token.set_balance(&buyer, &OFFER_PRICE);
    let nonce = client.get_nonce(&buyer);

    reset_for_measurement(&env);
    client.buy_offer(&buyer, &offer_id, &registry.id, &token.address, &nonce);

    assert_budget("marketplace.buy_offer", &env);
}

#[test]
fn bench_cancel_offer() {
    let (env, client, registry, credit_id, seller, _token) = setup();
    let offer_id = create_offer(&client, &seller, &credit_id, &registry.id);
    let nonce = client.get_nonce(&seller);

    reset_for_measurement(&env);
    client.cancel_offer(&seller, &offer_id, &registry.id, &nonce);

    assert_budget("marketplace.cancel_offer", &env);
}

#[test]
fn bench_update_offer_price() {
    let (env, client, registry, credit_id, seller, _token) = setup();
    let offer_id = create_offer(&client, &seller, &credit_id, &registry.id);
    let nonce = client.get_nonce(&seller);

    reset_for_measurement(&env);
    client.update_offer_price(&seller, &offer_id, &(OFFER_PRICE * 2), &nonce);

    assert_budget("marketplace.update_offer_price", &env);
}
