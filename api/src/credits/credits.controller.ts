import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  UseGuards,
  UseInterceptors,
  DefaultValuePipe,
  ParseIntPipe,
  Request,
  UsePipes,
  ValidationPipe,
  HttpCode,
  HttpStatus,
  ForbiddenException,
  forwardRef,
  Inject,
  Optional,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiQuery,
  ApiParam,
  ApiBody,
} from '@nestjs/swagger';
import { CreditsService } from './credits.service';
import { ETagCacheInterceptor } from './etag-cache.interceptor';
import { IssueCreditDto } from './dto/issue-credit.dto';
import { TransferCreditDto } from './dto/transfer-credit.dto';
import { SplitCreditDto } from './dto/split-credit.dto';
import { ExpireCreditDto } from './dto/expire-credit.dto';
import { DisputeCreditDto } from './dto/dispute-credit.dto';
import { ResolveDisputeDto } from './dto/resolve-dispute.dto';
import { MergeCreditsDto } from './dto/merge-credits.dto';
import { BatchStatusTransitionDto } from './dto/batch-status-transition.dto';
import { CreditMetadata, CreditStatus, TONNES_SCALE } from '@shared';
import {
  DrawdownForecastService,
  DrawdownProjection,
} from './drawdown-forecast.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AdminGuard } from '../admin/admin.guard';
import { PageResult, CursorPageResult } from './credit.repository';
import { BulkCreditsDto } from './dto/bulk-credits.dto';
import { Idempotent } from '../common/idempotency.interceptor';
import { RetirementService } from '../retirement/retirement.service';
import { RetireDto } from '../retirement/dto/retire.dto';

@ApiTags('credits')
@Controller('credits')
export class CreditsController {
  constructor(
    private readonly creditsService: CreditsService,
    @Inject(forwardRef(() => RetirementService))
    private readonly retirementService: RetirementService,
    @Optional()
    private readonly drawdownForecastService?: DrawdownForecastService,
  ) {}

  @ApiOperation({ summary: 'Issue a new carbon credit' })
  @ApiResponse({ status: 201, description: 'Credit issued successfully' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @UseGuards(JwtAuthGuard)
  @Idempotent()
  @Post('issue')
  issueCredit(
    @Body() dto: IssueCreditDto,
  ): Promise<{ creditId: string; estimatedFeeStroops?: number }> {
    return this.creditsService.issueCredit(dto);
  }

  @ApiOperation({ summary: 'Bulk fetch credits by IDs' })
  @ApiResponse({ status: 200, description: 'Returns credit metadata array' })
  @Post('bulk')
  @UsePipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false }),
  )
  async getBulkCredits(@Body() dto: BulkCreditsDto): Promise<CreditMetadata[]> {
    return this.creditsService.getBulkCredits(dto.ids);
  }

  @ApiOperation({ summary: 'List credits with optional filters' })
  @ApiResponse({ status: 200, description: 'Paginated list of credits' })
  @Get()
  async listCredits(
    @Query('methodology') methodology?: string,
    @Query('geography') geography?: string,
    @Query('vintage_year') vintageYear?: string,
    @Query('status') status?: string,
    @Query('min_tonnes') minTonnes?: string,
    @Query('max_tonnes') maxTonnes?: string,
    @Query('cursor') cursor?: string,
    @Query('page') page: string = '1',
    @Query('limit') limit: string = '20',
  ): Promise<
    | {
        data: CreditMetadata[];
        total: number;
        page: number;
        limit: number;
      }
    | {
        data: CreditMetadata[];
        next_cursor: string | null;
        limit: number;
        /** Signals to callers that offset pagination is deprecated. */
        pagination_mode: 'cursor';
      }
  > {
    const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 1, 1), 100);

    // Cursor-based path (preferred — O(1) at any depth)
    if (cursor !== undefined) {
      return this.creditsService.listCreditsCursor({
        methodology,
        geography,
        vintageYear: vintageYear ? parseInt(vintageYear, 10) : undefined,
        status,
        minTonnes,
        maxTonnes,
        cursor,
        limit: parsedLimit,
      });
    }

    const parsedPage = Math.max(parseInt(page, 10) || 1, 1);

    // Offset-based path (deprecated — emits warning header via service layer)
    return this.creditsService.listCredits({
      methodology,
      geography,
      vintageYear: vintageYear ? parseInt(vintageYear, 10) : undefined,
      status,
      minTonnes,
      maxTonnes,
      page: parsedPage,
      limit: parsedLimit,
    });
  }

  // Issue #541: declared before `:id` so NestJS routes /credits/count here
  // rather than treating "count" as a credit ID.
  @ApiOperation({ summary: 'Get total number of credits ever issued' })
  @ApiResponse({ status: 200, description: 'Total credit count' })
  @Get('count')
  async getCreditCount(): Promise<{ count: number }> {
    const count = await this.creditsService.getCreditCount();
    return { count };
  }

  @ApiOperation({ summary: 'Get pending credit count for a verifier' })
  @ApiResponse({
    status: 200,
    description: 'Pending credit count for the verifier',
  })
  @Get('verifier/:address/pending-count')
  async getVerifierPendingCount(
    @Param('address') address: string,
  ): Promise<{ address: string; pendingCount: number }> {
    return this.creditsService.getVerifierPendingCount(address);
  }

  @ApiOperation({ summary: 'Get credit by ID' })
  @ApiResponse({ status: 200, description: 'Credit metadata' })
  @ApiResponse({ status: 304, description: 'Not Modified (ETag match)' })
  @ApiResponse({ status: 404, description: 'Credit not found' })
  @UseInterceptors(ETagCacheInterceptor)
  @Get(':id')
  async getCredit(@Param('id') id: string): Promise<CreditMetadata> {
    return this.creditsService.getCredit(id);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // GET /credits/:id/provenance
  // ─────────────────────────────────────────────────────────────────────────────

  @ApiOperation({
    summary: 'Get credit provenance',
    description:
      'Returns the full lifecycle of a credit including all events (submit, approval, transfers, retirement)',
  })
  @ApiBearerAuth()
  @ApiParam({
    name: 'id',
    description: 'Hex-encoded credit ID',
    example: 'abc123def456',
  })
  @ApiResponse({
    status: 200,
    description: 'Ordered array of lifecycle events.',
    schema: {
      example: [
        {
          action: 'Submitted',
          actor: 'GABC...',
          timestamp: 1700000000,
          txHash: 'tx123',
        },
        {
          action: 'Approved',
          actor: 'GVFY...',
          timestamp: 1700001000,
          txHash: 'tx456',
        },
      ],
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized — valid JWT required.',
  })
  @ApiResponse({
    status: 404,
    description: 'Credit not found or provenance unavailable.',
  })
  @UseGuards(JwtAuthGuard)
  @Get(':id/provenance')
  async getCreditProvenance(@Param('id') creditId: string): Promise<
    Array<{
      action: string;
      actor: string;
      timestamp: number;
      txHash: string;
    }>
  > {
    return this.creditsService.getCreditProvenance(creditId);
  }

  @ApiOperation({
    summary: 'Get inventory drawdown forecast for a credit',
    description:
      'Calculates 30, 90, and 180-day moving average retirement velocities and projected months until inventory depletion. Returns null for months when velocity is zero.',
  })
  @ApiParam({
    name: 'id',
    description: 'Hex-encoded credit ID',
    example: 'abc123def456',
  })
  @ApiResponse({
    status: 200,
    description: 'Drawdown projection for the requested credit',
  })
  @ApiResponse({ status: 404, description: 'Credit not found' })
  @Get(':id/drawdown-forecast')
  async getDrawdownForecast(
    @Param('id') creditId: string,
  ): Promise<DrawdownProjection> {
    const credit = await this.creditsService.getCredit(creditId);
    const currentInventory =
      Number(BigInt(credit.tonnes)) / Number(TONNES_SCALE);
    const retirements = await this.retirementService.listRetirements(1, 1000);
    const history = retirements.data
      .filter((r) => r.credit_id === creditId)
      .map((r) => ({
        date: new Date(
          r.retired_at > 1e12 ? r.retired_at : r.retired_at * 1000,
        ),
        tonnesRetired: Number(BigInt(r.tonnes_retired)) / Number(TONNES_SCALE),
      }));

    const forecastService =
      this.drawdownForecastService ?? new DrawdownForecastService();
    return forecastService.calculateDrawdownProjection(
      creditId,
      currentInventory,
      history,
    );
  }

  @ApiOperation({ summary: 'List credits by project' })
  @ApiQuery({ name: 'page', required: false, type: Number, example: 1 })
  @ApiQuery({ name: 'limit', required: false, type: Number, example: 20 })
  @Get('project/:projectId')
  async listByProject(
    @Param('projectId') projectId: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number = 20,
  ): Promise<{ data: string[]; total: number; page: number; limit: number }> {
    const safePage = Math.max(parseInt(String(page), 10) || 1, 1);
    const safeLimit = Math.min(
      Math.max(parseInt(String(limit), 10) || 1, 1),
      100,
    );
    return this.creditsService.listCreditsByProject(
      projectId,
      safePage,
      safeLimit,
    );
  }

  @ApiOperation({
    summary: 'List credits by owner (paginated)',
    description:
      'Contract-side pagination via get_credits_by_owner_paginated — avoids fetching the full owner credit list to serve one page.',
  })
  @Get('owner/:owner')
  async listByOwner(
    @Param('owner') owner: string,
    @Query('offset', new DefaultValuePipe(0), ParseIntPipe) offset: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ): Promise<{ data: string[]; offset: number; limit: number }> {
    return this.creditsService.listCreditsByOwner(owner, offset, limit);
  }

  @ApiOperation({ summary: 'Transfer a credit to another address' })
  @ApiResponse({ status: 200, description: 'Credit transferred successfully' })
  @ApiResponse({ status: 400, description: 'Caller does not own this credit' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @UseGuards(JwtAuthGuard)
  @Idempotent()
  @Post(':id/transfer')
  async transferCredit(
    @Param('id') creditId: string,
    @Body() dto: TransferCreditDto,
    @Request() req: any,
  ): Promise<CreditMetadata> {
    return this.creditsService.transferCredit(
      creditId,
      dto.to,
      req.user.account,
      dto.nonce,
    );
  }

  @ApiOperation({ summary: 'Split a credit into two child credits' })
  @ApiResponse({ status: 201, description: 'Credit split successfully' })
  @ApiResponse({ status: 400, description: 'Caller does not own this credit' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @UseGuards(JwtAuthGuard)
  @Idempotent()
  @Post(':id/split')
  async splitCredit(
    @Param('id') creditId: string,
    @Body() dto: SplitCreditDto,
    @Request() req: any,
  ): Promise<{ childCredit1: string; childCredit2: string }> {
    return this.creditsService.splitCredit(
      creditId,
      dto.splitTonnes,
      req.user.account,
      dto.nonce,
    );
  }

  // ── Issue #487: Credit merging ────────────────────────────────────────────

  /**
   * POST /api/v1/credits/merge
   *
   * Merge 2–20 Active credits owned by the same caller into a single new
   * credit.  Input credits are consumed (Retired); the new credit is Active
   * with tonnes = sum of inputs.
   *
   * All input credits must share the same project_id, vintage_year,
   * methodology, and geography.  JWT required.
   *
   * Note: The route is declared BEFORE `:id` sub-routes so NestJS does not
   * accidentally route /merge to a param handler.
   */
  @ApiOperation({
    summary: 'Merge multiple credits into one',
    description:
      'Merges 2–20 Active credits owned by the caller. All inputs must share project/vintage/methodology/geography.',
  })
  @ApiResponse({
    status: 201,
    description: 'Credits merged successfully',
    schema: {
      example: { mergedCreditId: 'deadbeef...', sourceCount: 3 },
    },
  })
  @ApiResponse({ status: 400, description: 'Invalid merge request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({
    status: 403,
    description:
      'Forbidden — callerPublicKey does not match authenticated user',
  })
  @UseGuards(JwtAuthGuard)
  @Idempotent()
  @Post('merge')
  async mergeCredits(
    @Body() dto: MergeCreditsDto,
    @Request() req: { user: { account: string } },
  ): Promise<{ mergedCreditId: string; sourceCount: number }> {
    const callerAccount = req.user.account;
    if (dto.callerPublicKey && dto.callerPublicKey !== callerAccount) {
      throw new ForbiddenException(
        'callerPublicKey does not match authenticated account',
      );
    }
    return this.creditsService.mergeCredits(
      callerAccount,
      dto.creditIds,
      dto.nonce,
    );
  }

  @ApiOperation({
    summary: 'Batch transition credits to Expired or Disputed',
    description:
      'Processes each credit sequentially with partial-success mode. ' +
      'Dispute actions require evidenceIpfsHash.',
  })
  @ApiResponse({ status: 201, description: 'Batch transition processed' })
  @ApiResponse({ status: 400, description: 'Invalid batch transition request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @UseGuards(JwtAuthGuard)
  @Post('batch-transition')
  async batchTransitionCredits(
    @Body() dto: BatchStatusTransitionDto,
    @Request() req: { user: { account: string } },
  ): Promise<{
    succeeded: string[];
    failed: Array<{ creditId: string; error: string }>;
  }> {
    return this.creditsService.batchTransitionCredits(dto, req.user.account);
  }

  /**
   * ## Thin proxy — retire via credit ID route
   *
   * `POST /credits/:id/retire` is a convenience route that delegates directly
   * to the **canonical** `POST /retirement` entrypoint via
   * `RetirementService.retireCredit()`.  Both routes share the same DTO shape
   * (`RetireDto`) and return an identical response:
   * `{ retirementId: string; certificateIpfsHash: string }`.
   *
   * The buyer is bound to the authenticated principal, never taken from the body.
   *
   * Do NOT add independent logic here — all retire business logic lives in
   * `RetirementService`.
   */
  @ApiOperation({
    summary: '(Proxy) Retire a credit — delegates to POST /retirement',
    description:
      'Thin proxy for POST /retirement. Uses the same RetireDto and returns the same response shape. The credit ID from the URL is used as the creditId field.',
  })
  @UseGuards(JwtAuthGuard)
  @Post(':id/retire')
  async retireCredit(
    @Param('id') creditId: string,
    @Body() body: RetireDto,
    @Request() req: { user: { account: string } },
  ): Promise<{ retirementId: string; certificateIpfsHash: string }> {
    return this.retirementService.retireCredit(
      creditId,
      { reason: body.reason, nonce: body.nonce, tonnes: body.tonnes },
      req.user.account,
    );
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // POST /credits/:id/expire  (#1103)
  // ─────────────────────────────────────────────────────────────────────────────

  @ApiOperation({
    summary: 'Expire a credit (admin only)',
    description:
      'Transitions an Active or Pending credit to Expired status. ' +
      'Only administrators may expire credits. Already Retired, Flagged, or Expired credits return 400.',
  })
  @ApiBearerAuth()
  @ApiParam({
    name: 'id',
    description: 'Hex-encoded credit ID',
    example: 'abc123def456',
  })
  @ApiBody({ type: ExpireCreditDto })
  @ApiResponse({
    status: 201,
    description:
      'Credit expired successfully. Returns updated credit metadata.',
  })
  @ApiResponse({
    status: 400,
    description:
      'Credit is already in a terminal state (Retired, Flagged, or Expired).',
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized — valid JWT required.',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden — admin access required.',
  })
  @ApiResponse({ status: 404, description: 'Credit not found.' })
  @UseGuards(JwtAuthGuard, AdminGuard)
  @Post(':id/expire')
  async expireCredit(
    @Param('id') creditId: string,
    @Body() dto: ExpireCreditDto,
  ): Promise<CreditMetadata> {
    return this.creditsService.expireCredit(creditId, dto);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // POST /credits/:id/dispute  (#1103)
  // ─────────────────────────────────────────────────────────────────────────────

  @ApiOperation({
    summary: 'Raise a dispute on a credit',
    description:
      'Transitions an Active credit to Disputed status. ' +
      'The caller must be the credit owner or a registered verifier. ' +
      'Evidence IPFS hash is stored and retrievable via GET /credits/:id.',
  })
  @ApiBearerAuth()
  @ApiParam({
    name: 'id',
    description: 'Hex-encoded credit ID',
    example: 'abc123def456',
  })
  @ApiBody({ type: DisputeCreditDto })
  @ApiResponse({
    status: 201,
    description:
      'Credit disputed successfully. Returns updated credit metadata with evidenceIpfsHash stored.',
  })
  @ApiResponse({
    status: 400,
    description: 'Credit is already Retired or Disputed.',
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized — valid JWT required.',
  })
  @ApiResponse({
    status: 403,
    description:
      'Forbidden — caller is not the owner or a registered verifier.',
  })
  @ApiResponse({ status: 404, description: 'Credit not found.' })
  @UseGuards(JwtAuthGuard)
  @Post(':id/dispute')
  async disputeCredit(
    @Param('id') creditId: string,
    @Body() dto: DisputeCreditDto,
    @Request() req: any,
  ): Promise<CreditMetadata> {
    return this.creditsService.disputeCredit(creditId, dto, req.user.account);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // POST /credits/:id/resolve-dispute  (#1103)
  // ─────────────────────────────────────────────────────────────────────────────

  @ApiOperation({
    summary: 'Resolve a dispute on a credit (admin only)',
    description:
      'Resolves a Disputed credit. Outcome codes: 0 = reinstate to Active, 1 = Flag, 2 = Retire. ' +
      'Only administrators may resolve disputes. Non-Disputed credits return 400.',
  })
  @ApiBearerAuth()
  @ApiParam({
    name: 'id',
    description: 'Hex-encoded credit ID',
    example: 'abc123def456',
  })
  @ApiBody({ type: ResolveDisputeDto })
  @ApiResponse({
    status: 201,
    description:
      'Dispute resolved. Returns updated credit metadata with new status.',
    schema: {
      example: {
        id: 'abc123',
        status: 'Active',
        tonnes: '1000000',
        methodology: 'VCS',
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Credit is not in Disputed status, or invalid outcome code.',
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized — valid JWT required.',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden — admin access required.',
  })
  @ApiResponse({ status: 404, description: 'Credit not found.' })
  @UseGuards(JwtAuthGuard, AdminGuard)
  @Post(':id/resolve-dispute')
  async resolveDispute(
    @Param('id') creditId: string,
    @Body() dto: ResolveDisputeDto,
  ): Promise<CreditMetadata> {
    return this.creditsService.resolveDispute(creditId, dto);
  }
}
