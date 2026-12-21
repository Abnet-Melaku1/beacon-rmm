import { STATUS_CODES } from 'node:http';
import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, type DomainErrorKind } from './domain-error.js';
import { RequestValidationError, type ValidationIssue } from './request-validation.js';

const STATUS_BY_KIND: Record<DomainErrorKind, HttpStatus> = {
  unauthenticated: HttpStatus.UNAUTHORIZED,
  forbidden: HttpStatus.FORBIDDEN,
  not_found: HttpStatus.NOT_FOUND,
  conflict: HttpStatus.CONFLICT,
  unavailable: HttpStatus.SERVICE_UNAVAILABLE,
};

interface Failure {
  status: number;
  detail?: string;
  errors?: ValidationIssue[];
}

/** Sends every error as RFC 9457 Problem Details, without exposing internal error messages. */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger(ProblemDetailsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const request = host.switchToHttp().getRequest<FastifyRequest>();
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    const { status, ...details } = describeFailure(exception);

    if (status >= 500) {
      this.logger.error({ err: exception, requestId: request.id }, 'Request failed');
    }
    if (status === 401) void reply.header('www-authenticate', 'Bearer');

    void reply
      .status(status)
      .type('application/problem+json')
      .send({
        type: 'about:blank',
        title: STATUS_CODES[status] ?? 'Error',
        status,
        ...details,
        // Without the query string, which may contain sensitive values.
        instance: request.url.split('?', 1)[0],
        requestId: request.id,
      });
  }
}

function describeFailure(exception: unknown): Failure {
  if (exception instanceof RequestValidationError) {
    return {
      status: HttpStatus.UNPROCESSABLE_ENTITY,
      detail: exception.message,
      errors: exception.issues,
    };
  }
  if (exception instanceof DomainError) {
    return { status: STATUS_BY_KIND[exception.kind], detail: exception.message };
  }
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    return status < 500 ? { status, detail: exception.message } : { status };
  }
  return { status: clientErrorStatus(exception) ?? HttpStatus.INTERNAL_SERVER_ERROR };
}

/** Fastify reports problems such as malformed JSON or an oversized body with a `statusCode`. */
function clientErrorStatus(exception: unknown): number | undefined {
  if (!(exception instanceof Error) || !('statusCode' in exception)) return undefined;
  const { statusCode } = exception;
  return typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500
    ? statusCode
    : undefined;
}
