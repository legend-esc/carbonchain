import { EventEmitter2 } from '@nestjs/event-emitter';
import { Socket, Server } from 'socket.io';
import { MarketplaceGateway } from './marketplace.gateway';
import { MarketplaceService } from './marketplace.service';
import { CacheService } from '../common/cache.service';

describe('MarketplaceGateway', () => {
  let gateway: MarketplaceGateway;
  let mockMarketplaceService: jest.Mocked<Partial<MarketplaceService>>;
  let mockCacheService: jest.Mocked<Partial<CacheService>>;
  let mockEmit: jest.Mock;
  let mockTo: jest.Mock;
  let mockClient: jest.Mocked<Partial<Socket>>;

  beforeEach(() => {
    mockMarketplaceService = {
      getListings: jest.fn(),
    };
    mockCacheService = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
    };
    mockEmit = jest.fn();
    mockTo = jest.fn().mockReturnValue({ emit: mockEmit });

    gateway = new MarketplaceGateway(
      new EventEmitter2(),
      mockMarketplaceService as MarketplaceService,
      mockCacheService as CacheService,
    );

    gateway.server = {
      to: mockTo,
      engine: { clientsCount: 7 },
      sockets: { adapter: { rooms: new Map() } },
    } as unknown as Server;

    mockClient = {
      id: 'client-1',
      join: jest.fn(),
      leave: jest.fn(),
      emit: jest.fn(),
    };

    gateway.handleConnection(mockClient as Socket);
  });

  describe('handleSubscribe', () => {
    it('allows subscribing to the "offers" room', () => {
      gateway.handleSubscribe(mockClient as Socket, { room: 'offers' });

      expect(mockClient.join).toHaveBeenCalledWith('marketplace:offers');
      expect(mockClient.emit).toHaveBeenCalledWith('subscribed', {
        room: 'offers',
      });
    });

    it('allows subscribing to a valid "credit:<64-hex>" room', () => {
      const creditRoom = `credit:${'a'.repeat(64)}`;
      gateway.handleSubscribe(mockClient as Socket, { room: creditRoom });

      expect(mockClient.join).toHaveBeenCalledWith(`marketplace:${creditRoom}`);
      expect(mockClient.emit).toHaveBeenCalledWith('subscribed', {
        room: creditRoom,
      });
    });

    it.each([
      'admin',
      'credit:not-hex',
      `credit:${'a'.repeat(63)}`,
      `credit:${'a'.repeat(65)}`,
      '',
      '../secret',
    ])('rejects invalid room name %s with an error payload', (invalidRoom) => {
      gateway.handleSubscribe(mockClient as Socket, { room: invalidRoom });

      expect(mockClient.join).not.toHaveBeenCalled();
      expect(mockClient.emit).toHaveBeenCalledWith('error', {
        message: 'Invalid room name',
        room: invalidRoom,
      });
    });
  });

  describe('handleGetStats', () => {
    it('computes live stats from MarketplaceService when cache misses', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      (mockMarketplaceService.getListings as jest.Mock).mockResolvedValue([
        {
          id: '1',
          seller: 'G1',
          credit_id: 'a'.repeat(64),
          price_xlm: '20',
          tonnes_available: '100',
          created_at: nowSec - 3600, // within 24h
          status: 'open',
        },
        {
          id: '2',
          seller: 'G2',
          credit_id: 'b'.repeat(64),
          price_xlm: '30',
          tonnes_available: '250',
          created_at: nowSec - 172800, // 48h ago (outside 24h)
          status: 'open',
        },
      ]);

      await gateway.handleGetStats(mockClient as Socket);

      expect(mockMarketplaceService.getListings).toHaveBeenCalled();
      expect(mockCacheService.set).toHaveBeenCalledWith(
        'marketplace:gateway:stats',
        { activeOffers: 2, dailyVolume: 100, averagePrice: 25 },
        30,
      );
      expect(mockClient.emit).toHaveBeenCalledWith('stats', {
        activeOffers: 2,
        dailyVolume: 100,
        averagePrice: 25,
        connectedBuyers: 7,
      });
    });

    it('returns cached stats without calling MarketplaceService on cache hit', async () => {
      (mockCacheService.get as jest.Mock).mockResolvedValue({
        activeOffers: 5,
        dailyVolume: 400,
        averagePrice: 18.5,
      });

      await gateway.handleGetStats(mockClient as Socket);

      expect(mockMarketplaceService.getListings).not.toHaveBeenCalled();
      expect(mockClient.emit).toHaveBeenCalledWith('stats', {
        activeOffers: 5,
        dailyVolume: 400,
        averagePrice: 18.5,
        connectedBuyers: 7,
      });
    });
  });

  describe('broadcast events', () => {
    it('broadcasts offer.created to marketplace:offers', () => {
      gateway.broadcastOfferCreated({ id: 'offer-1' });
      expect(mockTo).toHaveBeenCalledWith('marketplace:offers');
      expect(mockEmit).toHaveBeenCalledWith(
        'offer.created',
        expect.objectContaining({
          type: 'offer.created',
          data: { id: 'offer-1' },
        }),
      );
    });

    it('broadcasts price.updated to marketplace:credit:<id>', () => {
      const creditId = 'c'.repeat(64);
      gateway.broadcastPriceUpdate(creditId, 42.5);
      expect(mockTo).toHaveBeenCalledWith(`marketplace:credit:${creditId}`);
      expect(mockEmit).toHaveBeenCalledWith(
        'price.updated',
        expect.objectContaining({
          type: 'price.updated',
          data: { creditId, newPrice: 42.5 },
        }),
      );
    });
  });
});
