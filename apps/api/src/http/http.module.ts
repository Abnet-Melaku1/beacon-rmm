import { Module } from '@nestjs/common';
import { APP_FILTER, APP_PIPE } from '@nestjs/core';
import { minutes, ThrottlerModule } from '@nestjs/throttler';
import { ProblemDetailsFilter } from './problem-details.filter.js';
import { createValidationPipe } from './request-validation.js';

// Applies where a route uses a throttler guard, which also decides what "one client" is: an address
// or a device. An agent needs 6 requests a minute, and an office enrolling its machines shares one
// address, so 60 leaves room for both.
const DEFAULT_RATE_LIMIT = { ttl: minutes(1), limit: 60 };

/** Validation, error format and rate-limit settings for the whole application. */
@Module({
  imports: [ThrottlerModule.forRoot([DEFAULT_RATE_LIMIT])],
  providers: [
    { provide: APP_FILTER, useClass: ProblemDetailsFilter },
    { provide: APP_PIPE, useFactory: createValidationPipe },
  ],
})
export class HttpModule {}
