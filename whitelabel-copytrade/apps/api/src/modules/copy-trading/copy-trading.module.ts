import { LeaderFeeService } from './leader-fee.service';
import { LeadTraderApplicationService } from './lead-trader-application.service';
import { LeaderFeeController } from './leader-fee.controller';
import { LeadTraderApplicationController } from './lead-trader-application.controller';
import { Module, forwardRef } from '@nestjs/common';
import { CopyTradingController } from './copy-trading.controller';
import { TraderProfileService } from './trader-profile.service';
import { TraderStrategyService } from './trader-strategy.service';
import { StrategyValidationService } from './strategy-validation.service';
import { FollowerSubscriptionService } from './follower-subscription.service';
import { FollowerAllocationService } from './follower-allocation.service';
import { CopyPolicyService } from './copy-policy.service';
import { CopyOrderMapperService } from './copy-order-mapper.service';
import { FollowerRiskService } from './follower-risk.service';
import { CopyExecutionService } from './copy-execution.service';
import { CopyBudgetService } from './copy-budget.service';
import { CopyBudgetController } from './copy-budget.controller';
// GAP-61 operator surface: the tenant ceiling and the followers at or near it. Separate
// controller because these routes act on the whole tenant, not on the caller's own budget.
import { CopyBudgetAdminController } from './copy-budget-admin.controller';
// GAP-94: signed, expiring, revocable public share links. The signing key is read
// from the crypto service on first use, never at module construction, so a missing
// secret fails the first share request instead of preventing the app from booting.
import { PublicShareController } from './public-share.controller';
import { CopyExecutionTimelineController } from './copy-execution-timeline.controller';
import { PublicShareRateLimiter, PublicShareService } from './public-share.service';
import { PrismaPublicShareRepository, PrismaShareSubjectAdapter } from './public-share.repository';
import { CryptoService } from '../../infrastructure/crypto/crypto.service';
import { TraderPerformanceService } from './trader-performance.service';
// The canonical linked-period TWR arithmetic. TraderPerformanceService depends on it, so it must
// be a provider of this module; it was previously referenced only by a service that no module
// registered, which made the whole engine unreachable at runtime.
import { PerformanceCalculationService } from './performance-calculation.service';
import { PerformanceBenchmarkService } from './performance-benchmark.service';
import { PerformanceBenchmarkController } from './performance-benchmark.controller';
import { AllocationRebalanceController } from './allocation-rebalance.controller';
import { AllocationValuationController } from './allocation-valuation.controller';
import { AllocationRebalanceService } from './allocation-rebalance.service';
import { AllocationValuationRepository } from './allocation-valuation.repository';
import { RiskModule } from '../risk/risk.module';
import { TraderRankingService } from './trader-ranking.service';
import { CopyReconciliationService } from './copy-reconciliation.service';
import { CopySubscriptionRepository } from './copy-subscription.repository';
import { CopyExecutionRepository } from './copy-execution.repository';
import { LeaderEventSourceService } from './leader-event-source.service';
import { LeaderEventIngestionService } from './leader-event-ingestion.service';
import { LeaderFillSyncService } from './leader-fill-sync.service';
import { PrismaModule } from '../../infrastructure/prisma/prisma.module';
import { ExchangesModule } from '../exchanges/exchanges.module';
import { BillingModule } from '../billing/billing.module';
import { ComplianceModule } from '../compliance/compliance.module';
import { SecurityModule } from '../security/security.module';
import { OmsModule } from '../oms/oms.module';
import { OperationsModule } from '../operations/operations.module';

/**
 * Wiring with forwardRef only when needed, integrating Billing/Enforcement/Compliance/Security/Exchanges/Execution/Fees/Usage/Notifications/distributed locks.
 */
@Module({
  imports: [
    PrismaModule,
    // Exports TraderRiskScoreService, which the public trader profile publishes. RiskModule has no
    // imports of its own, so this direction cannot form a cycle.
    RiskModule,
    forwardRef(() => ExchangesModule),
    forwardRef(() => BillingModule),
    forwardRef(() => ComplianceModule),
    forwardRef(() => SecurityModule),
    // Phase 3: CopyExecutionService dispatches through the OMS
    // (OrderIntentService + OrderRoutingService). OmsModule imports this
    // module too, hence forwardRef on both sides.
    forwardRef(() => OmsModule),
    // FollowerSubscriptionService enforces trading maintenance windows through
    // MaintenanceModeService. OperationsModule imports this module too.
    forwardRef(() => OperationsModule),
  ],
  // AllocationRebalanceController and AllocationRebalanceService existed but were declared by no
  // module, so the preview route was unreachable in a running application while its controller spec
  // passed against a hand-constructed instance. A route that only tests can reach is not a route.
  controllers: [LeadTraderApplicationController, LeaderFeeController, 
    CopyTradingController,
    PerformanceBenchmarkController,
    AllocationRebalanceController,
    AllocationValuationController,
    // GAP-61: the follower's global active-copy budget. Registered here so the route exists in a
    // running application and not only in a spec that constructs the controller by hand.
    CopyBudgetController,
    CopyBudgetAdminController,
    // GAP-94: one controller for both the owner's routes and the single public
    // resolve route; the paths differ, the module does not.
    PublicShareController,
    // GAP-67: the follower's own timeline for one copy execution.
    CopyExecutionTimelineController,
  ],
  providers: [LeadTraderApplicationService, LeaderFeeService, 
    TraderProfileService,
    TraderStrategyService,
    StrategyValidationService,
    FollowerSubscriptionService,
    FollowerAllocationService,
    CopyPolicyService,
    CopyOrderMapperService,
    FollowerRiskService,
    CopyExecutionService,
    CopyBudgetService,
    PerformanceCalculationService,
    PerformanceBenchmarkService,
    TraderPerformanceService,
    TraderRankingService,
    CopyReconciliationService,
    CopySubscriptionRepository,
    CopyExecutionRepository,
    LeaderEventSourceService,
    LeaderEventIngestionService,
    LeaderFillSyncService,
    AllocationRebalanceService,
    AllocationValuationRepository,
    PrismaPublicShareRepository,
    PrismaShareSubjectAdapter,
    // Constructed by a factory for the same reason as the capability matrix: the
    // limiter's arguments (limit, window, clock) have defaults and are not
    // injectable tokens.
    {
      provide: PublicShareRateLimiter,
      useFactory: () => new PublicShareRateLimiter(),
    },
    {
      provide: PublicShareService,
      useFactory: (repository: PrismaPublicShareRepository, subjects: PrismaShareSubjectAdapter, crypto: CryptoService) =>
        new PublicShareService(repository, subjects, {
          // Lazy: `blindIndex` derives from the master secret, which is not readable
          // during dependency bootstrap.
          keyProvider: () => crypto.blindIndex('public-share-token-hmac'),
        }),
      inject: [PrismaPublicShareRepository, PrismaShareSubjectAdapter, CryptoService],
    },
  ],
  exports: [
    TraderProfileService,
    TraderStrategyService,
    StrategyValidationService,
    FollowerSubscriptionService,
    FollowerAllocationService,
    CopyPolicyService,
    CopyOrderMapperService,
    FollowerRiskService,
    CopyExecutionService,
    // Exported so OmsModule and ExecutionModule can evaluate the same budget the copy engine uses
    // rather than re-deriving it; a second implementation would be a second answer.
    CopyBudgetService,
    PerformanceCalculationService,
    TraderPerformanceService,
    TraderRankingService,
    CopyReconciliationService,
    CopySubscriptionRepository,
    CopyExecutionRepository,
    LeaderEventSourceService,
    LeaderEventIngestionService,
  ],
})
export class CopyTradingModule {}
