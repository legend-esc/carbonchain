import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  UseGuards,
  Request,
  Res,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminGuard } from './admin.guard';
import { AdminService, AdminStats, AuditContext } from './admin.service';
import type { VerifierCapabilities, AuditQueryOptions } from './admin.service';
import { ReportsService } from './reports.service';
import {
  ReconciliationService,
  type DiscrepancyRecord,
  type ReconciliationSummary,
} from '../reconciliation/reconciliation.service';
import { AdminAuditEntity } from './admin-audit.entity';
import { CreditStatus } from '../../../shared';
import type { Response as ExpressResponse } from 'express';

/** Pull IP + UA + request-id from the Express request for audit context. */
function buildAuditCtx(req: {
  user?: { account?: string; publicKey?: string };
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
}): AuditContext {
  const actor = req.user?.account ?? req.user?.publicKey ?? 'unknown';

  const rawIp =
    (req.headers?.['x-forwarded-for'] as string | undefined)
      ?.split(',')[0]
      ?.trim() ??
    req.ip ??
    req.socket?.remoteAddress ??
    null;

  return {
    actor,
    ipAddress: rawIp ?? undefined,
    userAgent: (req.headers?.['user-agent'] as string | undefined) ?? undefined,
    requestId:
      (req.headers?.['x-request-id'] as string | undefined) ?? undefined,
  };
}

@ApiTags('admin')
@UseGuards(JwtAuthGuard, AdminGuard)
@Controller('admin')
export class AdminController {
  constructor(
    private readonly adminService: AdminService,
    private readonly reportsService: ReportsService,
    private readonly reconciliationService: ReconciliationService,
  ) {}

  @ApiOperation({ summary: 'Get admin stats' })
  @ApiResponse({ status: 200, description: 'Admin statistics' })
  @Get('stats')
  getStats(): Promise<AdminStats> {
    return this.adminService.getStats();
  }

  // ─── Audit log ──────────────────────────────────────────────────────────

  /**
   * GET /admin/audit — Issue #934
   * Paginated + filterable audit log of all admin mutations.
   */
  @ApiOperation({ summary: 'Get paginated admin audit log (Issue #934)' })
  @ApiResponse({ status: 200, description: 'Audit log rows' })
  @ApiQuery({ name: 'actor', required: false })
  @ApiQuery({ name: 'action', required: false })
  @ApiQuery({ name: 'from', required: false, description: 'ISO 8601 date' })
  @ApiQuery({ name: 'to', required: false, description: 'ISO 8601 date' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'offset', required: false, type: Number })
  @Get('audit')
  getAuditLog(
    @Query('actor') actor?: string,
    @Query('action') action?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ): Promise<{ rows: AdminAuditEntity[]; total: number }> {
    const opts: AuditQueryOptions = {
      actor,
      action,
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    };
    return this.adminService.getAuditLog(opts);
  }

  // ─── Verifier management ────────────────────────────────────────────────

  @ApiOperation({ summary: 'Register a new verifier' })
  @ApiResponse({ status: 201, description: 'Verifier registered' })
  @Post('verifiers/register')
  registerVerifier(
    @Body() body: { address: string },
    @Request() req: object,
  ): Promise<{ registered: boolean; address: string }> {
    return this.adminService.registerVerifier(body.address, buildAuditCtx(req));
  }

  /**
   * POST /admin/verifiers/:id/suspend — remove a verifier on-chain.
   *
   * Calls `remove_verifier` on the credit_registry contract. The contract will
   * reject removal if the verifier still has pending credits assigned.
   * Consumes one admin nonce.
   */
  @ApiOperation({ summary: 'Suspend (remove) a verifier on-chain' })
  @ApiResponse({
    status: 200,
    description: 'Verifier suspended (removed on-chain)',
  })
  @Post('verifiers/:id/suspend')
  suspendVerifier(
    @Param('id') id: string,
    @Request() req: object,
  ): Promise<{ suspended: boolean }> {
    return this.adminService.suspendVerifier(id, buildAuditCtx(req));
  }

  /**
   * POST /admin/verifiers/:id/configure — NOT IMPLEMENTED.
   *
   * Configuring verifier services requires the verifier's own signature, not
   * the admin's. Verifiers must configure their own services via
   * POST /verifiers/:address/services in their own authenticated session.
   *
   * Returns 501 so the UI knows to hide this feature for admin sessions.
   */
  @ApiOperation({
    summary:
      'Configure verifier capabilities (NOT IMPLEMENTED — requires verifier signature)',
  })
  @ApiResponse({
    status: 501,
    description: 'Not implemented — requires verifier signature, not admin',
  })
  @Post('verifiers/:id/configure')
  configureVerifier(
    @Param('id') id: string,
    @Body() body: VerifierCapabilities,
    @Request() req: object,
  ): Promise<{ configured: boolean; verifierId: string }> {
    return this.adminService.configureVerifier(id, body, buildAuditCtx(req));
  }

  /**
   * POST /admin/credits/:id/flag — NOT IMPLEMENTED.
   *
   * Flagging a credit on-chain requires a verifier signature. Admin cannot
   * directly flag credits. Use POST /credits/:id/dispute from a verifier
   * authenticated session.
   *
   * Returns 501 so the UI knows to hide this feature.
   */
  @ApiOperation({
    summary:
      'Flag a credit for review (NOT IMPLEMENTED — requires verifier signature)',
  })
  @ApiResponse({
    status: 501,
    description: 'Not implemented — requires verifier signature, not admin',
  })
  @Post('credits/:id/flag')
  flagCredit(
    @Param('id') id: string,
    @Request() req: object,
  ): Promise<{ flagged: boolean; creditId: string; status: CreditStatus }> {
    return this.adminService.flagCredit(id, buildAuditCtx(req));
  }

  /**
   * POST /admin/methodologies — register a new carbon credit methodology.
   */
  @Post('methodologies')
  registerMethodology(
    @Body() body: { name: string; description: string },
    @Request() req: object,
  ): { registered: boolean; name: string; description: string } {
    return this.adminService.registerMethodology(
      body.name,
      body.description,
      buildAuditCtx(req),
    );
  }

  /**
   * GET /admin/nonce/:address — fetch the current replay-protection nonce.
   */
  @Get('nonce/:address')
  getNonce(
    @Param('address') address: string,
  ): Promise<{ address: string; nonce: number }> {
    return this.adminService.getNonce(address);
  }

  /**
   * POST /admin/required-approvals — set the minimum verifier approvals threshold.
   */
  @Post('required-approvals')
  setRequiredApprovals(
    @Body() body: { threshold: number },
    @Request() req: object,
  ): Promise<{ requiredApprovals: number }> {
    return this.adminService.setRequiredApprovals(
      body.threshold,
      buildAuditCtx(req),
    );
  }

  /**
   * POST /admin/pause — pause all contract operations.
   */
  @Post('pause')
  pause(@Request() req: object): Promise<{ paused: boolean }> {
    return this.adminService.pauseContract(buildAuditCtx(req));
  }

  /**
   * POST /admin/unpause — resume all contract operations.
   */
  @Post('unpause')
  unpause(@Request() req: object): Promise<{ paused: boolean }> {
    return this.adminService.unpauseContract(buildAuditCtx(req));
  }

  @ApiOperation({ summary: 'Set minimum verifier stake requirement' })
  @ApiResponse({ status: 200, description: 'Updated minimum stake' })
  @Post('min-stake')
  setMinStake(
    @Body() body: { amount: string; nonce: string },
    @Request() req: object,
  ): Promise<{ minStake: string }> {
    return this.adminService.setMinStake(
      body.amount,
      body.nonce,
      buildAuditCtx(req),
    );
  }

  @ApiOperation({
    summary: 'Slash a verifier stake (penalty for fraudulent approval)',
  })
  @ApiResponse({ status: 200, description: 'Slash applied' })
  @ApiResponse({ status: 404, description: 'Verifier not found or no stake' })
  @Post('verifiers/:address/slash')
  slashVerifier(
    @Param('address') address: string,
    @Body() body: { creditId: string; nonce: string },
    @Request() req: object,
  ): Promise<{ slashed: boolean; verifier: string; creditId: string }> {
    return this.adminService.slashVerifier(
      address,
      body.creditId,
      body.nonce,
      buildAuditCtx(req),
    );
  }

  /**
   * GET /admin/reports/export/compliance-csv
   * Streams UNFCCC/SEC-format CSV. Restricted to Admin or Auditor roles.
   */
  @Get('reports/export/compliance-csv')
  async exportComplianceCsv(@Res() res: ExpressResponse): Promise<void> {
    // Role comes from JWT; AdminGuard already checks for 'admin', but
    // ReportsService also gates on 'admin' | 'auditor' at the service level.
    const req = (res as unknown as { req: { user?: { role?: string } } }).req;
    const role = req?.user?.role ?? 'admin';

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="compliance-export.csv"',
    );
    res.setHeader('Transfer-Encoding', 'chunked');

    const generator = this.reportsService.generateComplianceCsv(role);
    for await (const chunk of generator) {
      res.write(chunk);
    }
    res.end();
  }

  // ─── Reconciliation ─────────────────────────────────────────────────────

  @ApiOperation({ summary: 'Trigger credit and offer reconciliation run' })
  @ApiResponse({ status: 200, description: 'Reconciliation run summary' })
  @Post('reconciliation/run')
  runReconciliation(): Promise<ReconciliationSummary> {
    return this.reconciliationService.runNightlyReconciliation();
  }

  @ApiOperation({ summary: 'List reconciliation discrepancies' })
  @ApiResponse({ status: 200, description: 'Discrepancy rows' })
  @ApiQuery({ name: 'entityType', required: false, enum: ['credit', 'offer'] })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'offset', required: false, type: Number })
  @Get('reconciliation/discrepancies')
  getReconciliationDiscrepancies(
    @Query('entityType') entityType?: 'credit' | 'offer',
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ): Promise<{ rows: DiscrepancyRecord[]; total: number }> {
    return this.reconciliationService.getDiscrepancies({
      entityType,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });
  }
}
