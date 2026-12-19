import { TestBed } from '@angular/core/testing';
import { StellarWalletService } from './stellar-wallet.service';

describe('StellarWalletService', () => {
  let service: StellarWalletService;

  beforeEach(() => {
    localStorage.clear();
    TestBed.configureTestingModule({});
    service = TestBed.inject(StellarWalletService);
  });

  afterEach(() => {
    // clean up any wallet mocks
    delete (window as any).freighter;
    delete (window as any).xBull;
    delete (window as any).albedo;
    vi.restoreAllMocks();
  });

  it('creates the service', () => {
    expect(service).toBeTruthy();
  });

  it('starts in disconnected state', () => {
    expect(service.state()).toBe('disconnected');
    expect(service.isConnected()).toBe(false);
    expect(service.publicKey()).toBeNull();
  });

  it('isFreighterInstalled returns false when window.freighter is absent', () => {
    expect(service.isFreighterInstalled).toBe(false);
  });

  it('isFreighterInstalled returns true when window.freighter is present', () => {
    (window as any).freighter = {};
    expect(service.isFreighterInstalled).toBe(true);
  });

  it('connect() throws and sets error state when Freighter is not installed', async () => {
    await expect(service.connect()).rejects.toThrow('Freighter wallet extension is not installed');
    expect(service.state()).toBe('error');
  });

  it('connect() sets error state when Freighter reports not connected', async () => {
    (window as any).freighter = {
      isConnected: async () => false,
      getPublicKey: async () => 'GABC',
    };
    await expect(service.connect()).rejects.toThrow();
    expect(service.state()).toBe('error');
  });

  it('connect() sets connected state and returns public key', async () => {
    (window as any).freighter = {
      isConnected: async () => true,
      getPublicKey: async () => 'GABC123XYZ',
      getNetworkDetails: async () => ({
        network: 'TESTNET',
        networkPassphrase: 'Test SDF Network ; September 2015',
      }),
    };
    const key = await service.connect();
    expect(key).toBe('GABC123XYZ');
    expect(service.state()).toBe('connected');
    expect(service.publicKey()).toBe('GABC123XYZ');
    expect(service.isConnected()).toBe(true);
  });

  it('disconnect() resets state to disconnected', async () => {
    (window as any).freighter = {
      isConnected: async () => true,
      getPublicKey: async () => 'GABC123XYZ',
      getNetworkDetails: async () => ({
        network: 'TESTNET',
        networkPassphrase: 'Test SDF Network ; September 2015',
      }),
    };
    await service.connect();
    service.disconnect();
    expect(service.state()).toBe('disconnected');
    expect(service.publicKey()).toBeNull();
    expect(service.isConnected()).toBe(false);
  });

  it('signTransaction() throws when wallet is not connected', async () => {
    await expect(service.signTransaction('xdr-string')).rejects.toThrow('Wallet is not connected');
  });

  it('signTransaction() returns signed XDR when connected', async () => {
    (window as any).freighter = {
      isConnected: async () => true,
      getPublicKey: async () => 'GABC123',
      getNetworkDetails: async () => ({
        network: 'TESTNET',
        networkPassphrase: 'Test SDF Network ; September 2015',
      }),
      signTransaction: async (xdr: string) => `signed:${xdr}`,
    };
    await service.connect();
    const result = await service.signTransaction('raw-xdr', 'Test SDF Network ; September 2015');
    expect(result).toBe('signed:raw-xdr');
  });

  it('getNetworkDetails() throws when Freighter is not installed', async () => {
    await expect(service.getNetworkDetails()).rejects.toThrow(
      'Freighter wallet extension is not installed',
    );
  });

  it('getNetworkDetails() returns network info', async () => {
    (window as any).freighter = {
      getNetworkDetails: async () => ({
        network: 'TESTNET',
        networkPassphrase: 'Test SDF Network ; September 2015',
      }),
    };
    const details = await service.getNetworkDetails();
    expect(details.network).toBe('TESTNET');
  });

  // ── Issue #539: network persistence across reload ──────────────────────────

  describe('network persistence', () => {
    it('connect() persists both address and network to localStorage', async () => {
      (window as any).freighter = {
        isConnected: async () => true,
        getPublicKey: async () => 'GABC123XYZ',
        getNetworkDetails: async () => ({
          network: 'TESTNET',
          networkPassphrase: 'Test SDF Network ; September 2015',
        }),
      };

      await service.connect();

      expect(localStorage.getItem('cc_wallet_address')).toBe('GABC123XYZ');
      expect(localStorage.getItem('cc_wallet_network')).toBe('testnet');
      expect(service.network()).toBe('testnet');
    });

    it('connect() maps Freighter PUBLIC network to mainnet', async () => {
      (window as any).freighter = {
        isConnected: async () => true,
        getPublicKey: async () => 'GABC123XYZ',
        getNetworkDetails: async () => ({
          network: 'PUBLIC',
          networkPassphrase: 'Public Global Stellar Network ; September 2015',
        }),
      };

      await service.connect();

      expect(localStorage.getItem('cc_wallet_network')).toBe('mainnet');
      expect(service.network()).toBe('mainnet');
    });

    it('restores wallet address and network from localStorage across a reload (new service instance)', async () => {
      (window as any).freighter = {
        isConnected: async () => true,
        getPublicKey: async () => 'GABC123XYZ',
        getNetworkDetails: async () => ({
          network: 'TESTNET',
          networkPassphrase: 'Test SDF Network ; September 2015',
        }),
      };
      await service.connect();

      // Simulate a page reload: localStorage survives, Angular does not —
      // a brand new injector/service instance is created.
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({});
      const reloaded = TestBed.inject(StellarWalletService);

      expect(reloaded.publicKey()).toBe('GABC123XYZ');
      expect(reloaded.network()).toBe('testnet');
      expect(reloaded.state()).toBe('connected');
    });

    it('disconnect() clears the persisted address and network', async () => {
      (window as any).freighter = {
        isConnected: async () => true,
        getPublicKey: async () => 'GABC123XYZ',
        getNetworkDetails: async () => ({
          network: 'TESTNET',
          networkPassphrase: 'Test SDF Network ; September 2015',
        }),
      };
      await service.connect();

      service.disconnect();

      expect(localStorage.getItem('cc_wallet_address')).toBeNull();
      expect(localStorage.getItem('cc_wallet_network')).toBeNull();
      expect(service.network()).toBeNull();
    });

    it('checkNetworkMatch() flags a mismatch when Freighter is on a different network than persisted', async () => {
      (window as any).freighter = {
        isConnected: async () => true,
        getPublicKey: async () => 'GABC123XYZ',
        getNetworkDetails: async () => ({
          network: 'TESTNET',
          networkPassphrase: 'Test SDF Network ; September 2015',
        }),
      };
      await service.connect();
      expect(service.networkMismatch()).toBe(false);

      // User switches Freighter to mainnet without reconnecting.
      (window as any).freighter.getNetworkDetails = async () => ({
        network: 'PUBLIC',
        networkPassphrase: 'Public Global Stellar Network ; September 2015',
      });

      const matches = await service.checkNetworkMatch();

      expect(matches).toBe(false);
      expect(service.networkMismatch()).toBe(true);
    });

    it('checkNetworkMatch() clears the mismatch once networks agree again', async () => {
      (window as any).freighter = {
        isConnected: async () => true,
        getPublicKey: async () => 'GABC123XYZ',
        getNetworkDetails: async () => ({
          network: 'PUBLIC',
          networkPassphrase: 'Public Global Stellar Network ; September 2015',
        }),
      };
      await service.connect();

      (window as any).freighter.getNetworkDetails = async () => ({
        network: 'TESTNET',
        networkPassphrase: 'Test SDF Network ; September 2015',
      });
      await service.checkNetworkMatch();
      expect(service.networkMismatch()).toBe(true);

      (window as any).freighter.getNetworkDetails = async () => ({
        network: 'PUBLIC',
        networkPassphrase: 'Public Global Stellar Network ; September 2015',
      });
      const matches = await service.checkNetworkMatch();

      expect(matches).toBe(true);
      expect(service.networkMismatch()).toBe(false);
    });

    it('checkNetworkMatch() verifies persisted testnet and Freighter on testnet results in no mismatch', async () => {
      (window as any).freighter = {
        isConnected: async () => true,
        getPublicKey: async () => 'GABC123XYZ',
        getNetworkDetails: async () => ({
          network: 'TESTNET',
          networkPassphrase: 'Test SDF Network ; September 2015',
        }),
      };
      await service.connect();
      expect(service.network()).toBe('testnet');
      expect(service.networkMismatch()).toBe(false);

      const matches = await service.checkNetworkMatch();
      expect(matches).toBe(true);
      expect(service.networkMismatch()).toBe(false);
    });
  });

  // ── Issue #1558: XLM balance parsing and 404 handling ────────────────────

  describe('XLM balance fetching (#1558)', () => {
    it('parses Horizon balance in XLM directly without dividing by 1,000,000', async () => {
      (window as any).freighter = {
        getNetworkDetails: async () => ({
          network: 'TESTNET',
          networkPassphrase: 'Test SDF Network ; September 2015',
        }),
      };
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            balances: [{ asset_type: 'native', balance: '10000.0000000' }],
          }),
          { status: 200 },
        ),
      );

      const balance = await service.getXlmBalance('GABC123');
      expect(balance).toBe(10000);
      expect(service.isAccountUnfunded()).toBe(false);
    });

    it('treats Horizon 404 as 0 XLM and marks account unfunded', async () => {
      (window as any).freighter = {
        getNetworkDetails: async () => ({
          network: 'TESTNET',
          networkPassphrase: 'Test SDF Network ; September 2015',
        }),
      };
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('Not Found', { status: 404 }),
      );

      const balance = await service.getXlmBalance('GUNFUNDED');
      expect(balance).toBe(0);
      expect(service.isAccountUnfunded()).toBe(true);
    });
  });

  // ── Issue #1559: Multi-provider signing and futurenet Horizon URL ────────

  describe('multi-provider signing and Horizon URLs (#1559)', () => {
    it('getHorizonUrl() resolves futurenet, testnet, and mainnet', async () => {
      expect(service.getHorizonUrl()).toBe('https://horizon-testnet.stellar.org');

      (window as any).freighter = {
        isConnected: async () => true,
        getPublicKey: async () => 'GFUTURE',
        getNetworkDetails: async () => ({
          network: 'FUTURENET',
          networkPassphrase: 'Test SDF Future Network ; October 2022',
        }),
      };
      await service.connect();
      expect(service.getHorizonUrl()).toBe('https://horizon-futurenet.stellar.org');

      (window as any).freighter.getNetworkDetails = async () => ({
        network: 'PUBLIC',
        networkPassphrase: 'Public Global Stellar Network ; September 2015',
      });
      await service.connect();
      expect(service.getHorizonUrl()).toBe('https://horizon.stellar.org');
    });

    it('routes signTransaction() through xBull adapter when xBull is active', async () => {
      const signSpy = vi.fn().mockResolvedValue({ signedXDR: 'xbull-signed-xdr' });
      (window as any).xBull = {
        connect: async () => ({ publicKey: 'GXBULL123' }),
        sign: signSpy,
        getPublicKey: async () => 'GXBULL123',
      };

      await service.connectWithProvider('xbull');
      const signed = await service.signTransaction('raw-xdr', 'Test SDF Network ; September 2015');

      expect(signed).toBe('xbull-signed-xdr');
      expect(signSpy).toHaveBeenCalledWith({
        xdr: 'raw-xdr',
        networkPassphrase: 'Test SDF Network ; September 2015',
      });
    });

    it('routes signTransaction() through Albedo adapter when Albedo is active', async () => {
      const txSpy = vi.fn().mockResolvedValue({
        signed_envelope_xdr: 'albedo-signed-xdr',
        network: 'testnet',
      });
      (window as any).albedo = {
        publicKey: async () => ({ pubkey: 'GALBEDO123', network: 'testnet' }),
        tx: txSpy,
      };

      await service.connectWithProvider('albedo');
      const signed = await service.signTransaction('raw-xdr', 'Test SDF Network ; September 2015');

      expect(signed).toBe('albedo-signed-xdr');
      expect(txSpy).toHaveBeenCalledWith({
        xdr: 'raw-xdr',
        network: 'Test SDF Network ; September 2015',
        submit: false,
      });
    });
  });
});
