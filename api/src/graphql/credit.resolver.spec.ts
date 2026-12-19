import { buildSchema, parse, validate } from 'graphql';
import { In, Repository } from 'typeorm';
import { CreditResolver } from './credit.resolver';
import { createGraphqlLoaders, GraphqlContext } from './graphql-loaders';
import { complexityLimitRule, depthLimitRule } from './graphql-limits';
import { CreditEntity } from '../credits/credit.entity';
import { ProjectEntity } from '../projects/project.entity';
import { RetirementEntity } from '../retirement/retirement.entity';
import { VerifierEntity } from '../verifiers/verifier.entity';

describe('CreditResolver & GraphQL DataLoaders (Issue #1548)', () => {
  let creditRepo: jest.Mocked<Repository<CreditEntity>>;
  let projectRepo: jest.Mocked<Repository<ProjectEntity>>;
  let retirementRepo: jest.Mocked<Repository<RetirementEntity>>;
  let verifierRepo: jest.Mocked<Repository<VerifierEntity>>;
  let resolver: CreditResolver;

  beforeEach(() => {
    creditRepo = {
      find: jest.fn().mockResolvedValue([]),
      findBy: jest.fn().mockResolvedValue([]),
      findOneBy: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<Repository<CreditEntity>>;

    projectRepo = {
      find: jest.fn().mockResolvedValue([]),
      findBy: jest.fn().mockResolvedValue([]),
      findOneBy: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<Repository<ProjectEntity>>;

    retirementRepo = {
      find: jest.fn().mockResolvedValue([]),
      findBy: jest.fn().mockResolvedValue([]),
      findOneBy: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<Repository<RetirementEntity>>;

    verifierRepo = {
      find: jest.fn().mockResolvedValue([]),
      findBy: jest.fn().mockResolvedValue([]),
      findOneBy: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<Repository<VerifierEntity>>;

    resolver = new CreditResolver(
      creditRepo,
      projectRepo,
      retirementRepo,
      verifierRepo,
    );
  });

  it('batches credit and project lookups via In(...) within a request', async () => {
    creditRepo.findBy.mockResolvedValue([
      { id: 'c1', projectId: 'p1' } as CreditEntity,
      { id: 'c2', projectId: 'p2' } as CreditEntity,
    ]);
    projectRepo.findBy.mockResolvedValue([
      { id: 'p1', name: 'Project 1' } as ProjectEntity,
      { id: 'p2', name: 'Project 2' } as ProjectEntity,
    ]);

    const ctx: GraphqlContext = {
      loaders: createGraphqlLoaders(creditRepo, projectRepo, retirementRepo),
    };

    const [c1, c2] = await Promise.all([
      resolver.getCredit('c1', ctx),
      resolver.getCredit('c2', ctx),
    ]);
    const [p1, p2] = await Promise.all([
      resolver.resolveProject(c1!, ctx),
      resolver.resolveProject(c2!, ctx),
    ]);

    expect(creditRepo.findBy).toHaveBeenCalledTimes(1);
    expect(creditRepo.findBy).toHaveBeenCalledWith({ id: In(['c1', 'c2']) });
    expect(projectRepo.findBy).toHaveBeenCalledTimes(1);
    expect(projectRepo.findBy).toHaveBeenCalledWith({ id: In(['p1', 'p2']) });
    expect(p1?.name).toBe('Project 1');
    expect(p2?.name).toBe('Project 2');
  });

  it('batches resolveRetirements via DataLoader without N+1 queries', async () => {
    retirementRepo.findBy.mockResolvedValue([
      { id: 'r1', creditId: 'c1' } as RetirementEntity,
      { id: 'r2', creditId: 'c1' } as RetirementEntity,
      { id: 'r3', creditId: 'c2' } as RetirementEntity,
    ]);

    const ctx: GraphqlContext = {
      loaders: createGraphqlLoaders(creditRepo, projectRepo, retirementRepo),
    };

    const [retC1, retC2, retC3] = await Promise.all([
      resolver.resolveRetirements({ id: 'c1' } as CreditEntity, ctx),
      resolver.resolveRetirements({ id: 'c2' } as CreditEntity, ctx),
      resolver.resolveRetirements({ id: 'c3' } as CreditEntity, ctx),
    ]);

    expect(retirementRepo.findBy).toHaveBeenCalledTimes(1);
    expect(retirementRepo.findBy).toHaveBeenCalledWith({
      creditId: In(['c1', 'c2', 'c3']),
    });
    expect(retC1).toHaveLength(2);
    expect(retC2).toHaveLength(1);
    expect(retC3).toEqual([]);
  });

  it('does not serve stale cached entities across separate requests', async () => {
    creditRepo.findBy
      .mockResolvedValueOnce([{ id: 'c1', status: 'ACTIVE' } as CreditEntity])
      .mockResolvedValueOnce([{ id: 'c1', status: 'RETIRED' } as CreditEntity]);

    const req1Ctx: GraphqlContext = {
      loaders: createGraphqlLoaders(creditRepo, projectRepo, retirementRepo),
    };
    const firstRead = await resolver.getCredit('c1', req1Ctx);
    expect(firstRead?.status).toBe('ACTIVE');

    const req2Ctx: GraphqlContext = {
      loaders: createGraphqlLoaders(creditRepo, projectRepo, retirementRepo),
    };
    const secondRead = await resolver.getCredit('c1', req2Ctx);
    expect(secondRead?.status).toBe('RETIRED');
    expect(creditRepo.findBy).toHaveBeenCalledTimes(2);
  });

  it('applies bounded limit/offset pagination to list queries', async () => {
    await resolver.getCredits(undefined, 250, 20);
    expect(creditRepo.find).toHaveBeenCalledWith({ take: 100, skip: 20 });

    await resolver.getProjects({ methodology: 'REDD+' }, 15, -5);
    expect(projectRepo.find).toHaveBeenCalledWith({
      where: { methodology: 'REDD+' },
      take: 15,
      skip: 0,
    });

    await resolver.getVerifiers(undefined, undefined);
    expect(verifierRepo.find).toHaveBeenCalledWith({ take: 50, skip: 0 });
  });

  it('rejects queries exceeding depth or complexity limits', () => {
    const schema = buildSchema(`
      type Node {
        id: ID!
        child: Node
      }
      type Query {
        root: Node
      }
    `);

    const deepDoc = parse(`
      query DeepQuery {
        root {
          child {
            child {
              child {
                id
              }
            }
          }
        }
      }
    `);

    const depthErrors = validate(schema, deepDoc, [depthLimitRule(3)]);
    expect(depthErrors).toHaveLength(1);
    expect(depthErrors[0].message).toContain('exceeds maximum allowed depth');

    const complexErrors = validate(schema, deepDoc, [complexityLimitRule(3)]);
    expect(complexErrors).toHaveLength(1);
    expect(complexErrors[0].message).toContain(
      'exceeds maximum allowed complexity',
    );
  });
});
