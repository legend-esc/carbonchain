/**
 * Issue #1320 — GraphQL resolvers for credit metadata and ownership.
 *
 * Implements Query and field resolvers for Credit, Project, Retirement and
 * Verifier types defined in `schema.gql`. Request-scoped DataLoader instances
 * are injected via the GraphQL context to batch loads without leaking stale
 * entities across requests.
 */
import {
  Resolver,
  Query,
  ResolveField,
  Args,
  Parent,
  Context,
} from '@nestjs/graphql';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, FindOptionsWhere } from 'typeorm';
import { CreditEntity } from '../credits/credit.entity';
import { ProjectEntity } from '../projects/project.entity';
import { RetirementEntity } from '../retirement/retirement.entity';
import { VerifierEntity } from '../verifiers/verifier.entity';
import type { GraphqlContext } from './graphql-loaders';

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;

function normalizePagination(
  limit?: number,
  offset?: number,
): { take: number; skip: number } {
  const rawLimit = limit ?? DEFAULT_PAGE_LIMIT;
  const take = Math.min(Math.max(1, Math.floor(rawLimit)), MAX_PAGE_LIMIT);
  const skip = Math.max(0, Math.floor(offset ?? 0));
  return { take, skip };
}

/** Optional filter shape accepted by the `credits` / `projects` queries. */
interface CreditFilter {
  methodology?: string;
  geography?: string;
  status?: string;
  owner?: string;
  projectId?: string;
  vintageYear?: number;
}

@Resolver('Credit')
export class CreditResolver {
  constructor(
    @InjectRepository(CreditEntity)
    private readonly creditRepository: Repository<CreditEntity>,

    @InjectRepository(ProjectEntity)
    private readonly projectRepository: Repository<ProjectEntity>,

    @InjectRepository(RetirementEntity)
    private readonly retirementRepository: Repository<RetirementEntity>,

    @InjectRepository(VerifierEntity)
    private readonly verifierRepository: Repository<VerifierEntity>,
  ) {}

  // ── Query resolvers ─────────────────────────────────────────────────────────

  @Query('credit')
  async getCredit(
    @Args('id') id: string,
    @Context() ctx?: GraphqlContext,
  ): Promise<CreditEntity | null> {
    if (ctx?.loaders?.creditLoader) {
      return ctx.loaders.creditLoader.load(id);
    }
    return (await this.creditRepository.findOneBy({ id })) ?? null;
  }

  @Query('credits')
  async getCredits(
    @Args('filter') filter?: CreditFilter,
    @Args('limit') limit?: number,
    @Args('offset') offset?: number,
  ): Promise<CreditEntity[]> {
    const { take, skip } = normalizePagination(limit, offset);
    if (!filter) {
      return this.creditRepository.find({ take, skip });
    }

    const where: FindOptionsWhere<CreditEntity> = {};
    if (filter.methodology !== undefined)
      where.methodology = filter.methodology;
    if (filter.geography !== undefined) where.geography = filter.geography;
    if (filter.status !== undefined) where.status = filter.status as any;
    if (filter.owner !== undefined) where.owner = filter.owner;
    if (filter.projectId !== undefined) where.projectId = filter.projectId;
    if (filter.vintageYear !== undefined)
      where.vintageYear = filter.vintageYear;

    return this.creditRepository.find({ where, take, skip });
  }

  @Query('project')
  async getProject(
    @Args('id') id: string,
    @Context() ctx?: GraphqlContext,
  ): Promise<ProjectEntity | null> {
    if (ctx?.loaders?.projectLoader) {
      return ctx.loaders.projectLoader.load(id);
    }
    return (await this.projectRepository.findOneBy({ id })) ?? null;
  }

  @Query('projects')
  async getProjects(
    @Args('filter') filter?: CreditFilter,
    @Args('limit') limit?: number,
    @Args('offset') offset?: number,
  ): Promise<ProjectEntity[]> {
    const { take, skip } = normalizePagination(limit, offset);
    if (!filter) {
      return this.projectRepository.find({ take, skip });
    }

    const where: FindOptionsWhere<ProjectEntity> = {};
    if (filter.methodology !== undefined)
      where.methodology = filter.methodology;

    return this.projectRepository.find({ where, take, skip });
  }

  @Query('verifier')
  async getVerifier(
    @Args('address') address: string,
  ): Promise<VerifierEntity | null> {
    return (await this.verifierRepository.findOneBy({ address })) ?? null;
  }

  @Query('verifiers')
  async getVerifiers(
    @Args('limit') limit?: number,
    @Args('offset') offset?: number,
  ): Promise<VerifierEntity[]> {
    const { take, skip } = normalizePagination(limit, offset);
    return this.verifierRepository.find({ take, skip });
  }

  @Query('retirement')
  async getRetirement(
    @Args('id') id: string,
  ): Promise<RetirementEntity | null> {
    return (await this.retirementRepository.findOneBy({ id })) ?? null;
  }

  // ── Field resolvers ─────────────────────────────────────────────────────────

  /**
   * Resolve `Credit.project` via per-request DataLoader to batch-load projects
   * for a list of credits in a single DB round-trip.
   */
  @ResolveField('project')
  async resolveProject(
    @Parent() credit: CreditEntity,
    @Context() ctx?: GraphqlContext,
  ): Promise<ProjectEntity | null> {
    if (!credit.projectId) return null;
    if (ctx?.loaders?.projectLoader) {
      return ctx.loaders.projectLoader.load(credit.projectId);
    }
    return (
      (await this.projectRepository.findOneBy({ id: credit.projectId })) ?? null
    );
  }

  /**
   * Resolve `Credit.retirements` via per-request DataLoader to batch-load
   * retirements across a list of credits without N+1 SQL queries.
   */
  @ResolveField('retirements')
  async resolveRetirements(
    @Parent() credit: CreditEntity,
    @Context() ctx?: GraphqlContext,
  ): Promise<RetirementEntity[]> {
    if (ctx?.loaders?.retirementsByCreditLoader) {
      return ctx.loaders.retirementsByCreditLoader.load(credit.id);
    }
    return this.retirementRepository.findBy({ creditId: credit.id });
  }
}
