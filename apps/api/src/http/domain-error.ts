export type DomainErrorKind =
  'unauthenticated' | 'forbidden' | 'not_found' | 'conflict' | 'unavailable';

/**
 * An expected failure of a business rule. Services throw these without knowing about HTTP; the
 * exception filter picks the status code. The message is sent to the client.
 */
export abstract class DomainError extends Error {
  abstract readonly kind: DomainErrorKind;
}
