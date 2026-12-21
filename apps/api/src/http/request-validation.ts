import { StandardSchemaValidationPipe } from '@nestjs/common';

const MAX_REPORTED_ISSUES = 20;

export interface ValidationIssue {
  path: string;
  message: string;
}

export class RequestValidationError extends Error {
  constructor(readonly issues: ValidationIssue[]) {
    super('Request validation failed');
  }
}

/** Validates every parameter that declares a schema, e.g. `@Body({ schema })`. */
export function createValidationPipe(): StandardSchemaValidationPipe {
  return new StandardSchemaValidationPipe({
    exceptionFactory: (issues) =>
      new RequestValidationError(
        issues.slice(0, MAX_REPORTED_ISSUES).map(({ path = [], message }) => ({
          path: path
            .map((segment) => String(typeof segment === 'object' ? segment.key : segment))
            .join('.'),
          message,
        })),
      ),
  });
}
