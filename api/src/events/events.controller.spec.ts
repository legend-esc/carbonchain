import { NotFoundException } from '@nestjs/common';
import { EventsController } from './events.controller';
import { EventsService, SorobanEvent } from './events.service';

describe('EventsController (#1551)', () => {
  let controller: EventsController;
  let eventsService: { getEventById: jest.Mock; getEvents: jest.Mock };

  beforeEach(() => {
    eventsService = {
      getEventById: jest.fn(),
      getEvents: jest.fn(),
    };
    controller = new EventsController(
      eventsService as unknown as EventsService,
    );
  });

  it('returns the event when found', async () => {
    const event: SorobanEvent = {
      id: 'C1-10-e1',
      type: 'CreditMinted',
      contractId: 'C1',
      ledger: 10,
      timestamp: 1700000000,
      data: {},
    };
    eventsService.getEventById.mockResolvedValue(event);

    await expect(controller.getEventById('C1-10-e1')).resolves.toEqual(event);
  });

  it('throws NotFoundException (404) when no event matches', async () => {
    eventsService.getEventById.mockResolvedValue(undefined);

    await expect(controller.getEventById('missing-id')).rejects.toThrow(
      NotFoundException,
    );
  });
});
