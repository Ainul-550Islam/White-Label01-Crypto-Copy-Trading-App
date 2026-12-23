import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AllowAnyAuthenticated } from '../../common/decorators/permissions.decorator';
import { Public } from '../../common/decorators/public.decorator';
import type { AuthenticatedActor } from '@wlct/shared-types';
import type { TenantContext } from '../../common/types/request.types';
import { ConfirmEmailVerificationDto } from './dto/email-verification.dto';
import { EmailVerificationService } from './email-verification.service';

@Controller('auth/email-verification')
export class EmailVerificationController {
  constructor(private readonly verification: EmailVerificationService) {}

  @Post('request')
  @AllowAnyAuthenticated()
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ auth: { limit: 3, ttl: 300_000 } })
  async request(@CurrentUser() actor: AuthenticatedActor): Promise<{ accepted: true }> {
    await this.verification.issue(actor.tenantId, actor.userId);
    return { accepted: true };
  }

  @Public()
  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  @Throttle({ auth: { limit: 10, ttl: 300_000 } })
  async confirm(@CurrentTenant() tenant: TenantContext, @Body() dto: ConfirmEmailVerificationDto): Promise<{ verified: true }> {
    return this.verification.confirm(tenant.tenantId, dto.token);
  }
}
