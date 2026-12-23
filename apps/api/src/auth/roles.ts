import { Reflector } from '@nestjs/core';
import { USER_ROLES, type UserRole } from '../database/schema.js';

/** True when `actual` is `required` or a more privileged role. USER_ROLES runs from most to least. */
export const hasRole = (actual: UserRole, required: UserRole): boolean =>
  USER_ROLES.indexOf(actual) <= USER_ROLES.indexOf(required);

/**
 * The least privileged role a route allows, read by UserAuthGuard. Without it, any signed-in user
 * of the tenant may call the route.
 */
export const MinimumRole = Reflector.createDecorator<UserRole>();
