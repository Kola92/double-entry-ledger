import { Controller, Get } from '@nestjs/common';
import { HealthService, type HealthReport } from './health.service';

@Controller('health')
export class HealthController {
  // Nest builds HealthService and passes it in, the same way Angular's injector fills a constructor.
  constructor(private readonly health: HealthService) {}

  @Get()
  get(): HealthReport {
    return this.health.report();
  }
}
