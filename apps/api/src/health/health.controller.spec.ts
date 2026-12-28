import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { HealthController } from './health.controller';
import { HealthService } from './health.service';

describe('HealthController', () => {
  // This fails if decorator metadata is missing: Nest can't see the constructor's parameter type,
  // so it can't inject HealthService. That makes it the guard on the tsconfig setting.
  it('gets its HealthService injected and reports ok', async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [HealthService],
    }).compile();

    const controller = moduleRef.get(HealthController);
    expect(controller.get()).toEqual({ status: 'ok' });
    await moduleRef.close();
  });
});
