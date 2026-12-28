import { Injectable } from '@nestjs/common';

export interface HealthReport {
  status: 'ok';
}

// Health says the process is up and nothing more. It never touches the database, because a free
// Neon compute sleeps after five idle minutes, and an uptime check must not be the thing that wakes it.
@Injectable()
export class HealthService {
  report(): HealthReport {
    return { status: 'ok' };
  }
}
