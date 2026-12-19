import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Test } from '@nestjs/testing';

@Injectable()
class LifecycleProbeService implements OnModuleDestroy {
  destroyed = false;

  onModuleDestroy(): void {
    this.destroyed = true;
  }
}

describe('graceful shutdown hooks (#1515)', () => {
  it('executes OnModuleDestroy hooks when the Nest application closes', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [LifecycleProbeService],
    }).compile();

    const app = moduleRef.createNestApplication();
    const processOnSpy = jest.spyOn(process, 'on');
    app.enableShutdownHooks();
    await app.init();

    expect(processOnSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
    expect(processOnSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));

    const probe = app.get(LifecycleProbeService);
    expect(probe.destroyed).toBe(false);

    await app.close();
    processOnSpy.mockRestore();

    expect(probe.destroyed).toBe(true);
  });
});
