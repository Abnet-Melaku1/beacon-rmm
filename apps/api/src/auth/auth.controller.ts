import { Body, Controller, Header, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import { minutes, Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AuthService, type Session } from './auth.service.js';

export const REFRESH_COOKIE = 'beacon_refresh';

/**
 * HttpOnly: page scripts cannot read it, so an XSS bug cannot steal it. SameSite=Strict: other
 * sites cannot make the browser send it. Path: it goes only to the auth routes, nowhere else.
 */
const REFRESH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'strict',
  path: '/v1/auth',
} as const;

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().max(254),
  // Capped so nobody can make the server hash megabytes; far above any real password.
  password: z.string().min(1).max(1024),
});

interface LoginResponse {
  readonly accessToken: string;
  readonly tokenType: 'Bearer';
  readonly expiresIn: number;
}

type CookieRequest = FastifyRequest & { cookies: Record<string, string | undefined> };

@Controller('v1/auth')
@UseGuards(ThrottlerGuard)
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  // Each attempt costs ~35 ms of CPU, and guessing passwords is the attack: 10 a minute per address.
  @Post('login')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: minutes(1) } })
  @Header('Cache-Control', 'no-store')
  async login(
    @Body({ schema: loginSchema }) body: z.infer<typeof loginSchema>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<LoginResponse> {
    return this.respond(reply, await this.auth.login(body.email, body.password));
  }

  @Post('refresh')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async refresh(
    @Req() request: CookieRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<LoginResponse> {
    return this.respond(reply, await this.auth.refresh(request.cookies[REFRESH_COOKIE]));
  }

  @Post('logout')
  @HttpCode(204)
  async logout(
    @Req() request: CookieRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    await this.auth.logout(request.cookies[REFRESH_COOKIE]);
    void reply.clearCookie(REFRESH_COOKIE, REFRESH_COOKIE_OPTIONS);
  }

  private respond(reply: FastifyReply, session: Session): LoginResponse {
    void reply.setCookie(REFRESH_COOKIE, session.refreshToken, {
      ...REFRESH_COOKIE_OPTIONS,
      expires: session.refreshExpiresAt,
    });
    return {
      accessToken: session.accessToken.token,
      tokenType: 'Bearer',
      expiresIn: session.accessToken.expiresIn,
    };
  }
}
