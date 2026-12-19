import { In, Repository } from 'typeorm';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import DataLoader = require('dataloader');
import { CreditEntity } from '../credits/credit.entity';
import { ProjectEntity } from '../projects/project.entity';
import { RetirementEntity } from '../retirement/retirement.entity';

export interface GraphqlLoaders {
  creditLoader: DataLoader<string, CreditEntity | null>;
  projectLoader: DataLoader<string, ProjectEntity | null>;
  retirementsByCreditLoader: DataLoader<string, RetirementEntity[]>;
}

export interface GraphqlContext {
  req?: unknown;
  loaders: GraphqlLoaders;
}

/**
 * Creates a fresh set of per-request DataLoaders so entities are batched within
 * a single GraphQL request without leaking or serving stale data across requests.
 */
export function createGraphqlLoaders(
  creditRepository: Repository<CreditEntity>,
  projectRepository: Repository<ProjectEntity>,
  retirementRepository: Repository<RetirementEntity>,
): GraphqlLoaders {
  return {
    creditLoader: new DataLoader<string, CreditEntity | null>(
      async (ids: readonly string[]) => {
        const credits = await creditRepository.findBy({ id: In([...ids]) });
        const map = new Map(credits.map((c) => [c.id, c]));
        return ids.map((id) => map.get(id) ?? null);
      },
    ),
    projectLoader: new DataLoader<string, ProjectEntity | null>(
      async (ids: readonly string[]) => {
        const projects = await projectRepository.findBy({ id: In([...ids]) });
        const map = new Map(projects.map((p) => [p.id, p]));
        return ids.map((id) => map.get(id) ?? null);
      },
    ),
    retirementsByCreditLoader: new DataLoader<string, RetirementEntity[]>(
      async (creditIds: readonly string[]) => {
        const retirements = await retirementRepository.findBy({
          creditId: In([...creditIds]),
        });
        const grouped = new Map<string, RetirementEntity[]>();
        for (const retirement of retirements) {
          const list = grouped.get(retirement.creditId);
          if (list) {
            list.push(retirement);
          } else {
            grouped.set(retirement.creditId, [retirement]);
          }
        }
        return creditIds.map((id) => grouped.get(id) ?? []);
      },
    ),
  };
}
