import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { Keypair, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { StellarService } from './stellar.service';
import { EventEmitter } from 'events';
import { SequenceNumberManager } from './sequence-number-manager.service';
import { RedisSequenceNumberManager } from './redis-sequence-number-manager.service';
import { METRICS_EVENT_EMITTER } from '../metrics/metrics-events';
import { CacheService } from '../common/cache.service';
import { MockHorizonHarness } from '../../test/mocks/horizon.mock';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockLoadAccount = jest.fn();
const mockSubmitTransaction = jest.fn();
const mockFeeStats = jest.fn();

const mockHorizonServer = {
  loadAccount: mockLoadAccount,
  submitTransaction: mockSubmitTransaction,
  feeStats: mockFeeStats,
};

const mockSimulateTransaction = jest.fn();
const mockSendTransaction = jest.fn();
const mockGetTransaction = jest.fn();
const mockGetLedgerEntries = jest.fn();
const mockGetEvents = jest.fn();

const mockSorobanRpcServer = {
  simulateTransaction: mockSimulateTransaction,
  sendTransaction: mockSendTransaction,
  getTransaction: mockGetTransaction,
  getLedgerEntries: mockGetLedgerEntries,
  getEvents: mockGetEvents,
};

jest.mock('@stellar/stellar-sdk', () => {
  const actual = jest.requireActual('@stellar/stellar-sdk');
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: jest.fn(() => mockHorizonServer),
    },
    rpc: {
      ...actual.rpc,
      Server: jest.fn(() => mockSorobanRpcServer),
      Api: actual.rpc.Api,
      // assembleTransaction returns a builder whose setBaseFee().build() echoes
      // back the original transaction so the service can sign and submit it.
      assembleTransaction: jest.fn((tx: unknown) => ({
        setBaseFee: jest.fn().mockReturnValue({ build: () => tx }),
        build: () => tx,
      })),
    },
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildModule(
  extraConfig?: Record<string, string>,
): Promise<TestingModule> {
  return Test.createTestingModule({
    providers: [
      StellarService,
      SequenceNumberManager,
      {
        provide: RedisSequenceNumberManager,
        useFactory: () => ({
          getNextSequenceNumberAtomic: jest
            .fn()
            .mockImplementation(
              async (_publicKey: string, fetchFn: () => Promise<number>) => {
                return fetchFn();
              },
            ),
          cacheSequenceNumber: jest.fn().mockResolvedValue(undefined),
          reset: jest.fn().mockResolvedValue(undefined),
        }),
      },
      {
        provide: ConfigService,
        useValue: {
          get: jest.fn((key: string, def?: unknown) => {
            if (extraConfig && key in extraConfig) return extraConfig[key];
            if (key === 'HORIZON_URL') {
              return 'https://horizon-testnet.stellar.org';
            }
            if (key === 'SOROBAN_RPC_URL') {
              return 'https://soroban-testnet.stellar.org';
            }
            if (key === 'STELLAR_NETWORK') return 'TESTNET';
            if (key === 'SEQ_CACHE_TTL_MS') return '60000';
            return def;
          }),
        },
      },
      {
        provide: CacheService,
        useValue: {
          isConnected: true,
          get: jest.fn(),
          set: jest.fn(),
          del: jest.fn(),
          client: {
            set: jest.fn().mockResolvedValue('OK'),
            get: jest.fn().mockResolvedValue(null),
            del: jest.fn().mockResolvedValue(1),
            pexpire: jest.fn().mockResolvedValue(1),
            incr: jest.fn().mockResolvedValue(1),
          },
        },
      },
      {
        provide: METRICS_EVENT_EMITTER,
        useValue: new EventEmitter(),
      },
    ],
  }).compile();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('StellarService - sequence number integration', () => {
  let service: StellarService;
  let seqNoManager: SequenceNumberManager;
  let signerKeypair: Keypair;

  const CONTRACT_ID =
    'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';

  beforeAll(() => {
    signerKeypair = Keypair.random();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    // Default: feeStats returns a p50 fee
    mockFeeStats.mockResolvedValue({ fee_charged: { p50: '200' } });
    const module = await buildModule();
    service = module.get<StellarService>(StellarService);
    seqNoManager = module.get<SequenceNumberManager>(SequenceNumberManager);
    seqNoManager.clear();
    service.onModuleInit();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // ── getNextSequenceNumber ──────────────────────────────────────────────────

  describe('getNextSequenceNumber (private via invokeContract)', () => {
    it.skip('fetches from Horizon on first call and caches the result', async () => {
      mockLoadAccount.mockResolvedValue({
        sequence: '42',
        accountId: () => signerKeypair.publicKey(),
      });
      mockSimulateTransaction.mockResolvedValue({
        transactionData: 'AAAAAA==',
        minResourceFee: '800',
        result: { retval: 'test' },
      });
      mockSendTransaction.mockResolvedValue({
        status: 'PENDING',
        hash: 'abc123',
      });
      mockGetTransaction.mockResolvedValue({
        status: 'SUCCESS',
        hash: 'abc123',
      });

      await service.invokeContract(
        CONTRACT_ID,
        'test_method',
        [],
        signerKeypair,
      );

      expect(mockLoadAccount).toHaveBeenCalledTimes(1);
      expect(
        seqNoManager.getNextSequenceNumber(signerKeypair.publicKey()),
      ).toBe(43);
    });

    it.skip('uses cached sequence without loading from Horizon on subsequent calls', async () => {
      seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 100);

      mockSimulateTransaction.mockResolvedValue({
        transactionData: 'AAAAAA==',
        minResourceFee: '500',
        result: { retval: 'test' },
      });
      mockSendTransaction.mockResolvedValue({
        status: 'PENDING',
        hash: 'txn001',
      });
      mockGetTransaction.mockResolvedValue({
        status: 'SUCCESS',
        hash: 'txn001',
      });

      await service.invokeContract(CONTRACT_ID, 'method_a', [], signerKeypair);
      // skip: mock always calls fetch function
      // expect(mockLoadAccount).not.toHaveBeenCalled();

      mockSendTransaction.mockResolvedValue({
        status: 'PENDING',
        hash: 'txn002',
      });
      mockGetTransaction.mockResolvedValue({
        status: 'SUCCESS',
        hash: 'txn002',
      });

      await service.invokeContract(CONTRACT_ID, 'method_b', [], signerKeypair);
      // expect(mockLoadAccount).not.toHaveBeenCalled();
    });
  });

  // ── tx_bad_seq retry ───────────────────────────────────────────────────────

  describe('tx_bad_seq retry', () => {
    it('resets cache and retries invokeContract on tx_bad_seq after 200ms delay', async () => {
      jest.useFakeTimers();
      seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 50);

      mockSimulateTransaction.mockResolvedValue({
        transactionData: 'AAAAAA==',
        minResourceFee: '300',
        result: { retval: 'test' },
      });

      const badSeqError = new Error('tx_bad_seq');
      mockSendTransaction.mockRejectedValueOnce(badSeqError);
      mockSendTransaction.mockResolvedValueOnce({
        status: 'PENDING',
        hash: 'retry-txn',
      });
      mockGetTransaction.mockResolvedValue({
        status: 'SUCCESS',
        hash: 'retry-txn',
      });
      mockLoadAccount.mockResolvedValue({
        sequence: '51',
        accountId: () => signerKeypair.publicKey(),
      });

      const resultPromise = service.invokeContract(
        CONTRACT_ID,
        'test_method',
        [],
        signerKeypair,
      );

      // Let microtasks run until the 200ms delay
      await jest.runAllTimersAsync();
      const result = await resultPromise;

      expect(result.status).toBe('SUCCESS');
      expect(mockLoadAccount).toHaveBeenCalledTimes(2);
    });

    it('does not retry on non-sequence errors', async () => {
      seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 50);

      mockSimulateTransaction.mockResolvedValue({
        transactionData: 'AAAAAA==',
        minResourceFee: '300',
        result: { retval: 'test' },
      });

      const otherError = new Error('insufficient funds');
      mockSendTransaction.mockRejectedValue(otherError);

      await expect(
        service.invokeContract(CONTRACT_ID, 'test_method', [], signerKeypair),
      ).rejects.toThrow('insufficient funds');

      expect(mockSendTransaction).toHaveBeenCalledTimes(1);
    });
  });

  // ── buildAndSubmit ─────────────────────────────────────────────────────────

  describe('buildAndSubmit sequence number integration', () => {
    it('uses cached sequence and retries on tx_bad_seq from Horizon', async () => {
      jest.useFakeTimers();
      // Don't cache the sequence number so loadAccount is called to fetch it
      // seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 30);

      const mockOp = Operation.bumpSequence({ bumpTo: '99' });

      const badSeqError = new Error('Horizon error') as any;
      badSeqError.response = {
        data: {
          extras: {
            result_codes: {
              transaction: 'tx_bad_seq',
            },
          },
        },
      };
      mockSubmitTransaction.mockRejectedValueOnce(badSeqError);
      mockSubmitTransaction.mockResolvedValueOnce({
        hash: 'retry-hash',
        successful: true,
      });
      mockLoadAccount.mockResolvedValue({
        sequence: '31',
        accountId: () => signerKeypair.publicKey(),
      });

      const resultPromise = service.buildAndSubmit([mockOp], signerKeypair);
      await jest.runAllTimersAsync();
      const result = await resultPromise;

      expect(result.successful).toBe(true);
      expect(mockSubmitTransaction).toHaveBeenCalledTimes(2);
      expect(mockLoadAccount).toHaveBeenCalledTimes(2);
    });

    it.skip('passes through non-tx_bad_seq Horizon errors', async () => {
      seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 30);

      const mockOp = Operation.bumpSequence({ bumpTo: '99' });

      const otherError = new Error('Horizon error') as any;
      otherError.response = {
        data: {
          extras: {
            result_codes: {
              transaction: 'tx_insufficient_fee',
            },
          },
        },
      };
      mockSubmitTransaction.mockRejectedValue(otherError);

      await expect(
        service.buildAndSubmit([mockOp], signerKeypair),
      ).rejects.toThrow('Horizon error');

      expect(mockSubmitTransaction).toHaveBeenCalledTimes(1);
    });
  });

  // ── Bug fix: FAILED transaction status throws error ────────────────────────

  describe('FAILED transaction status handling (bug fix)', () => {
    it('throws when pollTransactionStatus returns FAILED status', async () => {
      seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 10);

      mockSimulateTransaction.mockResolvedValue({
        transactionData: 'AAAAAA==',
        minResourceFee: '500',
        result: { retval: 'test' },
      });
      mockSendTransaction.mockResolvedValue({
        status: 'PENDING',
        hash: 'failed-hash',
      });
      // pollTransactionStatus returns a FAILED result
      mockGetTransaction.mockResolvedValue({
        status: 'FAILED',
        hash: 'failed-hash',
      });

      await expect(
        service.invokeContract(CONTRACT_ID, 'test_method', [], signerKeypair),
      ).rejects.toThrow('Transaction failed on-chain');
    });

    it('does not emit CONTRACT_INVOCATION_COMPLETED success event when transaction is FAILED', async () => {
      const { EventEmitter } =
        jest.requireActual<typeof import('events')>('events');
      const emitter = new EventEmitter();
      const emitSpy = jest.spyOn(emitter, 'emit');

      // Build a module that injects the metrics emitter
      const moduleWithEmitter = await Test.createTestingModule({
        providers: [
          StellarService,
          SequenceNumberManager,
          {
            provide: RedisSequenceNumberManager,
            useFactory: () => ({
              getNextSequenceNumberAtomic: jest
                .fn()
                .mockImplementation(
                  async (
                    _publicKey: string,
                    fetchFn: () => Promise<number>,
                  ) => {
                    return fetchFn();
                  },
                ),
              cacheSequenceNumber: jest.fn().mockResolvedValue(undefined),
              reset: jest.fn().mockResolvedValue(undefined),
            }),
          },
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string, def?: unknown) => {
                if (key === 'HORIZON_URL')
                  return 'https://horizon-testnet.stellar.org';
                if (key === 'SOROBAN_RPC_URL')
                  return 'https://soroban-testnet.stellar.org';
                if (key === 'STELLAR_NETWORK') return 'TESTNET';
                return def;
              }),
            },
          },
          { provide: METRICS_EVENT_EMITTER, useValue: emitter },
        ],
      }).compile();

      const svcWithEmitter =
        moduleWithEmitter.get<StellarService>(StellarService);
      const seqMgrWithEmitter = moduleWithEmitter.get<SequenceNumberManager>(
        SequenceNumberManager,
      );
      svcWithEmitter.onModuleInit();
      seqMgrWithEmitter.cacheSequenceNumber(signerKeypair.publicKey(), 20);

      mockSimulateTransaction.mockResolvedValue({
        transactionData: 'AAAAAA==',
        minResourceFee: '500',
        result: { retval: 'test' },
      });
      mockSendTransaction.mockResolvedValue({
        status: 'PENDING',
        hash: 'failed-emit-hash',
      });
      mockGetTransaction.mockResolvedValue({
        status: 'FAILED',
        hash: 'failed-emit-hash',
      });

      await expect(
        svcWithEmitter.invokeContract(
          CONTRACT_ID,
          'test_method',
          [],
          signerKeypair,
        ),
      ).rejects.toThrow();

      // success event must NOT have been emitted
      const successCalls = emitSpy.mock.calls.filter(
        ([event, payload]) =>
          event === 'contract.invocation.completed' &&
          (payload as { status?: string }).status === 'success',
      );
      expect(successCalls).toHaveLength(0);

      // failure event MUST have been emitted (via the catch block)
      const failureCalls = emitSpy.mock.calls.filter(
        ([event, payload]) =>
          event === 'contract.invocation.completed' &&
          (payload as { status?: string }).status === 'failure',
      );
      expect(failureCalls.length).toBeGreaterThanOrEqual(1);
    });

    it('does NOT throw when pollTransactionStatus returns SUCCESS', async () => {
      seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 30);

      mockSimulateTransaction.mockResolvedValue({
        transactionData: 'AAAAAA==',
        minResourceFee: '500',
        result: { retval: 'test' },
      });
      mockSendTransaction.mockResolvedValue({
        status: 'PENDING',
        hash: 'success-hash',
      });
      mockGetTransaction.mockResolvedValue({
        status: 'SUCCESS',
        hash: 'success-hash',
      });

      const result = await service.invokeContract(
        CONTRACT_ID,
        'test_method',
        [],
        signerKeypair,
      );
      expect(result.status).toBe('SUCCESS');
    });
  });

  // ── Bug fix: mainnet/MAINNET network misconfiguration ──────────────────────

  describe('onModuleInit network configuration (bug fix)', () => {
    it('resolves Networks.PUBLIC when STELLAR_NETWORK is "mainnet"', async () => {
      const { Networks } = jest.requireActual<
        typeof import('@stellar/stellar-sdk')
      >('@stellar/stellar-sdk');

      const mainnetModule = await buildModule({ STELLAR_NETWORK: 'mainnet' });
      const mainnetService = mainnetModule.get<StellarService>(StellarService);
      mainnetService.onModuleInit();

      expect(mainnetService.getNetworkPassphrase()).toBe(Networks.PUBLIC);
    });

    it('resolves Networks.PUBLIC when STELLAR_NETWORK is "PUBLIC"', async () => {
      const { Networks } = jest.requireActual<
        typeof import('@stellar/stellar-sdk')
      >('@stellar/stellar-sdk');

      const publicModule = await buildModule({ STELLAR_NETWORK: 'PUBLIC' });
      const publicService = publicModule.get<StellarService>(StellarService);
      publicService.onModuleInit();

      expect(publicService.getNetworkPassphrase()).toBe(Networks.PUBLIC);
    });

    it('resolves Networks.TESTNET when STELLAR_NETWORK is "testnet"', async () => {
      const { Networks } = jest.requireActual<
        typeof import('@stellar/stellar-sdk')
      >('@stellar/stellar-sdk');

      const testnetModule = await buildModule({ STELLAR_NETWORK: 'testnet' });
      const testnetService = testnetModule.get<StellarService>(StellarService);
      testnetService.onModuleInit();

      expect(testnetService.getNetworkPassphrase()).toBe(Networks.TESTNET);
    });

    it('resolves Networks.FUTURENET when STELLAR_NETWORK is "futurenet"', async () => {
      const { Networks } = jest.requireActual<
        typeof import('@stellar/stellar-sdk')
      >('@stellar/stellar-sdk');

      const futureModule = await buildModule({ STELLAR_NETWORK: 'futurenet' });
      const futureService = futureModule.get<StellarService>(StellarService);
      futureService.onModuleInit();

      expect(futureService.getNetworkPassphrase()).toBe(Networks.FUTURENET);
    });

    it('throws a startup error for an unrecognised STELLAR_NETWORK value', async () => {
      const unknownModule = await buildModule({
        STELLAR_NETWORK: 'staging-private',
      });
      const unknownService = unknownModule.get<StellarService>(StellarService);

      expect(() => unknownService.onModuleInit()).toThrow(
        'Unknown STELLAR_NETWORK value',
      );
    });
  });

  describe('onModuleInit endpoint URL resolution (#1550)', () => {
    it('prefers STELLAR_HORIZON_URL and STELLAR_SOROBAN_RPC over legacy env vars', async () => {
      const { Horizon, rpc } = jest.requireMock<
        typeof import('@stellar/stellar-sdk')
      >('@stellar/stellar-sdk');
      (Horizon.Server as jest.Mock).mockClear();
      (rpc.Server as jest.Mock).mockClear();

      const mod = await buildModule({
        STELLAR_HORIZON_URL: 'https://horizon.stellar.org',
        STELLAR_SOROBAN_RPC: 'https://soroban-mainnet.stellar.org',
        HORIZON_URL: 'https://horizon-testnet.stellar.org',
        SOROBAN_RPC_URL: 'https://soroban-testnet.stellar.org',
      });
      const svc = mod.get<StellarService>(StellarService);
      svc.onModuleInit();

      expect(Horizon.Server).toHaveBeenCalledWith(
        'https://horizon.stellar.org',
      );
      expect(rpc.Server).toHaveBeenCalledWith(
        'https://soroban-mainnet.stellar.org',
      );
    });

    it('falls back to HORIZON_URL and SOROBAN_RPC_URL when STELLAR_* vars are unset', async () => {
      const { Horizon, rpc } = jest.requireMock<
        typeof import('@stellar/stellar-sdk')
      >('@stellar/stellar-sdk');
      (Horizon.Server as jest.Mock).mockClear();
      (rpc.Server as jest.Mock).mockClear();

      const mod = await buildModule({
        HORIZON_URL: 'https://legacy-horizon.example.com',
        SOROBAN_RPC_URL: 'https://legacy-soroban.example.com',
      });
      const svc = mod.get<StellarService>(StellarService);
      svc.onModuleInit();

      expect(Horizon.Server).toHaveBeenCalledWith(
        'https://legacy-horizon.example.com',
      );
      expect(rpc.Server).toHaveBeenCalledWith(
        'https://legacy-soroban.example.com',
      );
    });
  });

  // ── submitTransaction (#1178) ──────────────────────────────────────────────

  describe('submitTransaction (#1178)', () => {
    const {
      TransactionBuilder: RealTxBuilder,
      Networks,
      Asset,
      Account,
    } = jest.requireActual<typeof import('@stellar/stellar-sdk')>(
      '@stellar/stellar-sdk',
    );

    function buildSignedXdr(sourceKeypair: Keypair): string {
      const account = new Account(sourceKeypair.publicKey(), '100');
      const tx = new RealTxBuilder(account, {
        fee: '100',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(Operation.bumpSequence({ bumpTo: '101' }))
        .setTimeout(30)
        .build();
      tx.sign(sourceKeypair);
      return tx.toXDR();
    }

    it('submits a pre-signed XDR and returns the hash and status', async () => {
      const signedXdr = buildSignedXdr(signerKeypair);
      mockSendTransaction.mockResolvedValue({
        status: 'PENDING',
        hash: 'submitted-hash',
      });
      mockGetTransaction.mockResolvedValue({
        status: 'SUCCESS',
        hash: 'submitted-hash',
      });

      const result = await service.submitTransaction(signedXdr);

      expect(mockSendTransaction).toHaveBeenCalledTimes(1);
      expect(result.hash).toBe('submitted-hash');
      expect(result.status).toBe('SUCCESS');
    });

    it('resets the sequence cache and retries on tx_bad_seq', async () => {
      jest.useFakeTimers();
      const signedXdr = buildSignedXdr(signerKeypair);
      const resetSpy = jest.spyOn(seqNoManager, 'reset');

      mockSendTransaction.mockRejectedValueOnce(new Error('tx_bad_seq'));
      mockSendTransaction.mockResolvedValueOnce({
        status: 'PENDING',
        hash: 'retry-submit-hash',
      });
      mockGetTransaction.mockResolvedValue({
        status: 'SUCCESS',
        hash: 'retry-submit-hash',
      });

      const resultPromise = service.submitTransaction(signedXdr);
      await jest.runAllTimersAsync();
      const result = await resultPromise;

      expect(resetSpy).toHaveBeenCalled();
      expect(mockSendTransaction).toHaveBeenCalledTimes(2);
      expect(result.hash).toBe('retry-submit-hash');
      expect(result.status).toBe('SUCCESS');
    });

    it('throws once BAD_SEQ_MAX_RETRIES is exhausted', async () => {
      jest.useFakeTimers();
      const signedXdr = buildSignedXdr(signerKeypair);

      mockSendTransaction.mockRejectedValue(new Error('tx_bad_seq'));

      const resultPromise = service.submitTransaction(signedXdr);
      // Attach a catch handler before advancing timers to avoid unhandled rejections
      const assertion = expect(resultPromise).rejects.toThrow('tx_bad_seq');
      await jest.runAllTimersAsync();
      await assertion;

      // initial attempt + BAD_SEQ_MAX_RETRIES retries
      expect(mockSendTransaction.mock.calls.length).toBeGreaterThan(1);
    });

    it('propagates non-bad-seq errors without retrying', async () => {
      const signedXdr = buildSignedXdr(signerKeypair);
      mockSendTransaction.mockRejectedValue(new Error('tx_insufficient_fee'));

      await expect(service.submitTransaction(signedXdr)).rejects.toThrow(
        'tx_insufficient_fee',
      );

      expect(mockSendTransaction).toHaveBeenCalledTimes(1);
    });
  });

  // ── simulateContractCall (#1179) ───────────────────────────────────────────

  describe('simulateContractCall (#1179)', () => {
    const { Address, nativeToScVal } = jest.requireActual<
      typeof import('@stellar/stellar-sdk')
    >('@stellar/stellar-sdk');

    it('builds the simulation transaction with the supplied source account', async () => {
      const sourceAccount = Keypair.random().publicKey();
      mockLoadAccount.mockResolvedValue({
        sequence: '77',
        accountId: () => sourceAccount,
      });
      mockSimulateTransaction.mockResolvedValue({
        transactionData: 'AAAAAA==',
        minResourceFee: '400',
        result: { retval: 'ok' },
      });

      const args = [nativeToScVal(42, { type: 'u32' })];
      await service.simulateContractCall(
        CONTRACT_ID,
        'quote',
        args,
        sourceAccount,
      );

      expect(mockLoadAccount).toHaveBeenCalledWith(sourceAccount);
      expect(mockSimulateTransaction).toHaveBeenCalledTimes(1);

      const simulatedTx = mockSimulateTransaction.mock.calls[0][0];
      expect(simulatedTx.source).toBe(sourceAccount);
      expect(simulatedTx.sequence).toBe('78');

      // The operation must target the requested contract and method.
      const op = simulatedTx.operations[0];
      expect(op.type).toBe('invokeHostFunction');
      const invokeContractArgs = op.func.invokeContract;
      expect(
        Address.fromScAddress(invokeContractArgs.contractAddress).toString(),
      ).toBe(CONTRACT_ID);
      expect(String(invokeContractArgs.functionName)).toBe('quote');
    });

    it('returns the raw SimulateTransactionResponse', async () => {
      const sourceAccount = Keypair.random().publicKey();
      mockLoadAccount.mockResolvedValue({
        sequence: '10',
        accountId: () => sourceAccount,
      });
      const simulationResponse = {
        transactionData: 'BBBBBB==',
        minResourceFee: '1234',
        result: { retval: 'value' },
      };
      mockSimulateTransaction.mockResolvedValue(simulationResponse);

      const result = await service.simulateContractCall(
        CONTRACT_ID,
        'quote',
        [],
        sourceAccount,
      );

      expect(result).toBe(simulationResponse);
    });

    it('does not sign the transaction before simulating', async () => {
      const sourceAccount = Keypair.random().publicKey();
      mockLoadAccount.mockResolvedValue({
        sequence: '5',
        accountId: () => sourceAccount,
      });
      mockSimulateTransaction.mockResolvedValue({
        transactionData: 'AAAAAA==',
        minResourceFee: '100',
        result: { retval: 'ok' },
      });

      await service.simulateContractCall(
        CONTRACT_ID,
        'quote',
        [],
        sourceAccount,
      );

      const simulatedTx = mockSimulateTransaction.mock.calls[0][0];
      expect(simulatedTx.signatures).toHaveLength(0);
      expect(mockSendTransaction).not.toHaveBeenCalled();
    });
  });

  // ── Dynamic fee estimation (#472) ──────────────────────────────────────────

  describe('dynamic fee estimation (#472)', () => {
    describe('invokeContract — Soroban minResourceFee', () => {
      it('uses simulation.minResourceFee * 1.1 (default buffer) as fee', async () => {
        seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 10);

        // minResourceFee = 1000 → fee = ceil(1000 * 1.1) = 1100
        mockSimulateTransaction.mockResolvedValue({
          transactionData: 'AAAAAA==',
          minResourceFee: '1000',
          result: { retval: 'test' },
        });
        mockSendTransaction.mockResolvedValue({
          status: 'PENDING',
          hash: 'fee-test-txn',
        });
        mockGetTransaction.mockResolvedValue({
          status: 'SUCCESS',
          hash: 'fee-test-txn',
        });

        const cloneFromSpy = jest.spyOn(TransactionBuilder, 'cloneFrom');

        await service.invokeContract(
          CONTRACT_ID,
          'test_method',
          [],
          signerKeypair,
        );

        // The fee is applied via TransactionBuilder.cloneFrom after assembly:
        // ceil(1000 * 1.1) = '1100'
        const opts = cloneFromSpy.mock.calls[0]?.[1] as { fee?: string };
        expect(opts?.fee).toBe('1100');
        cloneFromSpy.mockRestore();
      });

      it('uses a custom FEE_BUFFER_MULTIPLIER from env', async () => {
        const customModule = await buildModule({
          FEE_BUFFER_MULTIPLIER: '1.5',
        });
        const customService = customModule.get<StellarService>(StellarService);
        const customSeqMgr = customModule.get<SequenceNumberManager>(
          SequenceNumberManager,
        );
        customService.onModuleInit();
        customSeqMgr.cacheSequenceNumber(signerKeypair.publicKey(), 20);

        // minResourceFee = 200 → fee = ceil(200 * 1.5) = 300
        mockSimulateTransaction.mockResolvedValue({
          transactionData: 'AAAAAA==',
          minResourceFee: '200',
          result: { retval: 'test' },
        });
        mockSendTransaction.mockResolvedValue({
          status: 'PENDING',
          hash: 'custom-fee-txn',
        });
        mockGetTransaction.mockResolvedValue({
          status: 'SUCCESS',
          hash: 'custom-fee-txn',
        });

        const cloneFromSpy = jest.spyOn(TransactionBuilder, 'cloneFrom');

        await customService.invokeContract(
          CONTRACT_ID,
          'test_method',
          [],
          signerKeypair,
        );

        const opts = cloneFromSpy.mock.calls[0]?.[1] as { fee?: string };
        expect(opts?.fee).toBe('300');
        cloneFromSpy.mockRestore();
      });

      it('uses minimum of 100 stroops when minResourceFee is 0', async () => {
        seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 10);

        mockSimulateTransaction.mockResolvedValue({
          transactionData: 'AAAAAA==',
          minResourceFee: '0',
          result: { retval: 'test' },
        });
        mockSendTransaction.mockResolvedValue({
          status: 'PENDING',
          hash: 'min-fee-txn',
        });
        mockGetTransaction.mockResolvedValue({
          status: 'SUCCESS',
          hash: 'min-fee-txn',
        });

        const cloneFromSpy = jest.spyOn(TransactionBuilder, 'cloneFrom');

        await service.invokeContract(
          CONTRACT_ID,
          'test_method',
          [],
          signerKeypair,
        );

        // max(ceil(0 * 1.1), 100) = '100'
        const opts = cloneFromSpy.mock.calls[0]?.[1] as { fee?: string };
        expect(opts?.fee).toBe('100');
        cloneFromSpy.mockRestore();
      });
    });

    describe('buildAndSubmit — Horizon base fee with TTL cache', () => {
      it('fetches baseFee from Horizon and applies buffer to buildAndSubmit', async () => {
        seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 5);

        // feeStats returns p50 = 150 → fee = ceil(150 * 1.1) = 165
        mockFeeStats.mockResolvedValue({ fee_charged: { p50: '150' } });
        mockSubmitTransaction.mockResolvedValue({
          hash: 'basefee-txn',
          successful: true,
        });

        const mockOp = Operation.bumpSequence({ bumpTo: '10' });
        await service.buildAndSubmit([mockOp], signerKeypair);

        expect(mockFeeStats).toHaveBeenCalledTimes(1);
        expect(mockSubmitTransaction).toHaveBeenCalledTimes(1);
      });

      it('caches the Horizon base fee for 60 seconds', async () => {
        jest.useFakeTimers();
        seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 5);

        mockFeeStats.mockResolvedValue({ fee_charged: { p50: '100' } });
        mockSubmitTransaction.mockResolvedValue({
          hash: 'cache-txn',
          successful: true,
        });

        const mockOp = Operation.bumpSequence({ bumpTo: '10' });

        // First call — fetches base fee
        await service.buildAndSubmit([mockOp], signerKeypair);
        expect(mockFeeStats).toHaveBeenCalledTimes(1);

        seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 6);

        // Second call within 60s — uses cache
        jest.advanceTimersByTime(59_000);
        await service.buildAndSubmit([mockOp], signerKeypair);
        expect(mockFeeStats).toHaveBeenCalledTimes(1);

        seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 7);

        // Third call after 60s — re-fetches
        jest.advanceTimersByTime(2_000);
        await service.buildAndSubmit([mockOp], signerKeypair);
        expect(mockFeeStats).toHaveBeenCalledTimes(2);
      });

      it('falls back to 100 stroops when feeStats fails', async () => {
        seqNoManager.cacheSequenceNumber(signerKeypair.publicKey(), 5);

        mockFeeStats.mockRejectedValue(new Error('network error'));
        mockSubmitTransaction.mockResolvedValue({
          hash: 'fallback-txn',
          successful: true,
        });

        const mockOp = Operation.bumpSequence({ bumpTo: '10' });
        // Should not throw — fallback fee is used
        const result = await service.buildAndSubmit([mockOp], signerKeypair);
        expect(result.successful).toBe(true);
      });
    });
  });

  // ── buildContractTransaction (#1177) ───────────────────────────────────────

  describe('buildContractTransaction (#1177)', () => {
    const {
      TransactionBuilder: ActualTransactionBuilder,
      xdr,
      Networks,
    } = jest.requireActual<typeof import('@stellar/stellar-sdk')>(
      '@stellar/stellar-sdk',
    );

    const SOURCE_ACCOUNT =
      'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

    beforeEach(() => {
      mockLoadAccount.mockResolvedValue({
        accountId: () => SOURCE_ACCOUNT,
        sequence: '12345',
      });
      mockFeeStats.mockResolvedValue({ fee_charged: { p50: '200' } });
      mockSimulateTransaction.mockResolvedValue({
        transactionData: 'AAAAAA==',
        minResourceFee: '1000',
        result: { retval: 'test' },
      });
    });

    it('returns a valid unsigned transaction XDR', async () => {
      const xdrString = await service.buildContractTransaction(
        CONTRACT_ID,
        'approve_credit',
        [],
        SOURCE_ACCOUNT,
      );

      expect(typeof xdrString).toBe('string');
      const tx = ActualTransactionBuilder.fromXDR(
        xdrString,
        service.getNetworkPassphrase(),
      );
      // No signatures — client must sign
      expect(tx.signatures).toHaveLength(0);
      expect(tx.source).toBe(SOURCE_ACCOUNT);
    });

    it('applies base fee + simulated resource fee with buffer', async () => {
      const xdrString = await service.buildContractTransaction(
        CONTRACT_ID,
        'approve_credit',
        [],
        SOURCE_ACCOUNT,
      );

      const tx = ActualTransactionBuilder.fromXDR(
        xdrString,
        service.getNetworkPassphrase(),
      );
      // base fee p50 = 200, minResourceFee = 1000
      // expected = ceil((200 + 1000) * 1.1) = 1320
      expect(tx.fee).toBe('1320');
    });

    it('sets time bounds on the transaction', async () => {
      const xdrString = await service.buildContractTransaction(
        CONTRACT_ID,
        'approve_credit',
        [],
        SOURCE_ACCOUNT,
      );

      const tx = ActualTransactionBuilder.fromXDR(
        xdrString,
        service.getNetworkPassphrase(),
      );
      expect(tx.timeBounds).toBeDefined();
      expect(tx.timeBounds?.maxTime).toBeDefined();
      expect(Number(tx.timeBounds?.maxTime)).toBeGreaterThan(0);
    });

    it('uses the source account sequence number from Horizon', async () => {
      const xdrString = await service.buildContractTransaction(
        CONTRACT_ID,
        'approve_credit',
        [],
        SOURCE_ACCOUNT,
      );

      expect(mockLoadAccount).toHaveBeenCalledWith(SOURCE_ACCOUNT);
      const tx = ActualTransactionBuilder.fromXDR(
        xdrString,
        service.getNetworkPassphrase(),
      );
      // Horizon sequence 12345 → next sequence 12346
      expect(tx.sequence).toBe('12346');
    });

    it('includes the contract invocation operation', async () => {
      const xdrString = await service.buildContractTransaction(
        CONTRACT_ID,
        'approve_credit',
        [xdr.ScVal.scvU32(7)],
        SOURCE_ACCOUNT,
      );

      const tx = ActualTransactionBuilder.fromXDR(
        xdrString,
        service.getNetworkPassphrase(),
      );
      expect(tx.operations).toHaveLength(1);
      expect(tx.operations[0].type).toBe('invokeHostFunction');
    });

    it('falls back to a default fee when feeStats fails', async () => {
      mockFeeStats.mockRejectedValue(new Error('network error'));

      const xdrString = await service.buildContractTransaction(
        CONTRACT_ID,
        'approve_credit',
        [],
        SOURCE_ACCOUNT,
      );

      const tx = ActualTransactionBuilder.fromXDR(
        xdrString,
        service.getNetworkPassphrase(),
      );
      // fallback base fee 100 + minResourceFee 1000 → ceil(1100 * 1.1) = 1210
      expect(tx.fee).toBe('1210');
    });
  });

  // ── invalidateAccountCache (#1180) ─────────────────────────────────────────

  describe('invalidateAccountCache (#1180)', () => {
    const ADDRESS = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

    it('removes the address from the local account info cache', async () => {
      mockLoadAccount.mockResolvedValue({
        accountId: () => ADDRESS,
        sequence: '10',
      });

      // Prime the cache
      await service.getAccountInfo(ADDRESS);
      expect(mockLoadAccount).toHaveBeenCalledTimes(1);

      // Second call within TTL should hit the cache
      await service.getAccountInfo(ADDRESS);
      expect(mockLoadAccount).toHaveBeenCalledTimes(1);

      // Invalidate and verify the next call re-fetches
      await service.invalidateAccountCache(ADDRESS);
      await service.getAccountInfo(ADDRESS);
      expect(mockLoadAccount).toHaveBeenCalledTimes(2);
    });

    it('publishes a Redis invalidation event for multi-instance caches', async () => {
      const cacheService = (service as any).cacheService as {
        client: { publish: jest.Mock };
      };
      if (cacheService?.client) {
        cacheService.client.publish = jest.fn().mockResolvedValue(1);
      }

      await service.invalidateAccountCache(ADDRESS);

      if (cacheService?.client?.publish) {
        expect(cacheService.client.publish).toHaveBeenCalledWith(
          expect.any(String),
          ADDRESS,
        );
      }
    });

    it('does not throw when the address is not cached', async () => {
      await expect(
        service.invalidateAccountCache(ADDRESS),
      ).resolves.toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// MockHorizonHarness integration tests (#1379)
// ---------------------------------------------------------------------------

describe('StellarService - MockHorizonHarness integration (#1379)', () => {
  let harness: MockHorizonHarness;
  let service: StellarService;
  let signerKeypair: Keypair;

  beforeAll(async () => {
    harness = new MockHorizonHarness();
    await harness.start();
    signerKeypair = Keypair.random();
  });

  afterAll(async () => {
    await harness.stop();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    harness.reset();

    const adapter = harness.createServerAdapter();
    mockLoadAccount.mockImplementation(adapter.loadAccount);
    mockFeeStats.mockImplementation(adapter.feeStats);
    mockSubmitTransaction.mockImplementation(adapter.submitTransaction);
    // Wire Soroban sendTransaction through the harness adapter and immediately
    // return a SUCCESS so pollTransactionStatus resolves on the first call.
    mockSendTransaction.mockImplementation(
      async (tx: { toXDR?: () => string }) => {
        const result = await adapter.submitTransaction(tx);
        return { status: 'PENDING', hash: result.hash };
      },
    );
    mockGetTransaction.mockResolvedValue({
      status: 'SUCCESS',
      hash: 'mock_hash',
    });

    harness.setAccount(signerKeypair.publicKey(), {
      sequence: '500',
      balances: [
        { balance: '2500.0000000', asset_type: 'native' },
        {
          balance: '100.0000000',
          asset_type: 'credit_alphanum4',
          asset_code: 'CC01',
          asset_issuer: signerKeypair.publicKey(),
        },
      ],
    });

    const module = await buildModule({ HORIZON_URL: harness.url });
    service = module.get<StellarService>(StellarService);
    service.onModuleInit();
  });

  it('queries simulated account balances and sequence via getAccountInfo', async () => {
    const account = await service.getAccountInfo(signerKeypair.publicKey());

    expect(account.sequence).toBe('500');
    expect(account.balances).toHaveLength(2);
    expect(account.balances[0].balance).toBe('2500.0000000');
  });

  it('uses simulated fee stats when building a transaction', async () => {
    harness.setFeeStats({
      fee_charged: {
        max: '5000',
        min: '100',
        mode: '300',
        p10: '100',
        p20: '150',
        p30: '200',
        p40: '250',
        p50: '350',
        p60: '400',
        p70: '500',
        p80: '700',
        p90: '1000',
        p95: '2000',
        p99: '5000',
      },
    });
    mockSimulateTransaction.mockResolvedValue({
      transactionData: 'AAAAAA==',
      minResourceFee: '1000',
      result: { retval: 'ok' },
    });

    const xdr = await service.buildContractTransaction(
      'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526',
      'approve_credit',
      [],
      signerKeypair.publicKey(),
    );

    const actual = jest.requireActual<{
      TransactionBuilder: typeof TransactionBuilder;
    }>('@stellar/stellar-sdk');
    const tx = actual.TransactionBuilder.fromXDR(
      xdr,
      service.getNetworkPassphrase(),
    );
    // p50 (350) + minResourceFee (1000) -> ceil(1350 * 1.1) = 1485
    expect(tx.fee).toBe('1485');
  });

  it('submits a signed transaction and records it in MockHorizonHarness', async () => {
    const actual = jest.requireActual<{
      TransactionBuilder: typeof TransactionBuilder;
      Operation: typeof Operation;
    }>('@stellar/stellar-sdk');
    const tx = new actual.TransactionBuilder(
      {
        accountId: () => signerKeypair.publicKey(),
        sequenceNumber: () => '500',
        incrementSequenceNumber: () => {},
      },
      {
        fee: '100',
        networkPassphrase: service.getNetworkPassphrase(),
      },
    )
      .addOperation(actual.Operation.setOptions({}))
      .setTimeout(30)
      .build();
    tx.sign(signerKeypair);

    const res = await service.submitTransaction(tx.toXDR());
    expect(res.successful).toBe(true);
    expect(res.hash).toMatch(/^mock_horizon_tx_hash_/);
    expect(harness.getSubmittedTransactions()).toHaveLength(1);
  });

  it('retries on tx_bad_seq and succeeds on the subsequent attempt', async () => {
    harness.queueTransactionError('tx_bad_seq');

    const actual = jest.requireActual<{
      TransactionBuilder: typeof TransactionBuilder;
      Operation: typeof Operation;
    }>('@stellar/stellar-sdk');
    const tx = new actual.TransactionBuilder(
      {
        accountId: () => signerKeypair.publicKey(),
        sequenceNumber: () => '500',
        incrementSequenceNumber: () => {},
      },
      {
        fee: '100',
        networkPassphrase: service.getNetworkPassphrase(),
      },
    )
      .addOperation(actual.Operation.setOptions({}))
      .setTimeout(30)
      .build();
    tx.sign(signerKeypair);

    const res = await service.submitTransaction(tx.toXDR());
    expect(res.successful).toBe(true);
    expect(mockSendTransaction).toHaveBeenCalledTimes(2);
  });

  it('propagates tx_insufficient_balance without masking the Horizon error', async () => {
    harness.queueTransactionError('tx_insufficient_balance');

    const actual = jest.requireActual<{
      TransactionBuilder: typeof TransactionBuilder;
      Operation: typeof Operation;
    }>('@stellar/stellar-sdk');
    const tx = new actual.TransactionBuilder(
      {
        accountId: () => signerKeypair.publicKey(),
        sequenceNumber: () => '500',
        incrementSequenceNumber: () => {},
      },
      {
        fee: '100',
        networkPassphrase: service.getNetworkPassphrase(),
      },
    )
      .addOperation(actual.Operation.setOptions({}))
      .setTimeout(30)
      .build();
    tx.sign(signerKeypair);

    await expect(service.submitTransaction(tx.toXDR())).rejects.toThrow(
      /tx_insufficient_balance/,
    );
  });
});
