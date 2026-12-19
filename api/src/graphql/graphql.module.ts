/**
 * Issue #1320 — GraphQL module: Apollo + NestJS schema-first setup.
 *
 * Uses `typePaths` to load `schema.gql` at runtime.  The playground and
 * introspection are enabled only in non-production environments, and per-request
 * DataLoaders + depth/complexity limits are configured.
 */
import { Module } from '@nestjs/common';
import { GraphQLModule } from '@nestjs/graphql';
import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreditEntity } from '../credits/credit.entity';
import { ProjectEntity } from '../projects/project.entity';
import { RetirementEntity } from '../retirement/retirement.entity';
import { VerifierEntity } from '../verifiers/verifier.entity';
import { CreditResolver } from './credit.resolver';
import { createGraphqlLoaders } from './graphql-loaders';
import {
  complexityLimitRule,
  depthLimitRule,
  MAX_QUERY_COMPLEXITY,
  MAX_QUERY_DEPTH,
} from './graphql-limits';

@Module({
  imports: [
    GraphQLModule.forRootAsync<ApolloDriverConfig>({
      driver: ApolloDriver,
      imports: [
        TypeOrmModule.forFeature([
          CreditEntity,
          ProjectEntity,
          RetirementEntity,
        ]),
      ],
      inject: [
        getRepositoryToken(CreditEntity),
        getRepositoryToken(ProjectEntity),
        getRepositoryToken(RetirementEntity),
      ],
      useFactory: (
        creditRepository: Repository<CreditEntity>,
        projectRepository: Repository<ProjectEntity>,
        retirementRepository: Repository<RetirementEntity>,
      ): ApolloDriverConfig => ({
        // Load all .gql schema files found anywhere in the dist tree.
        typePaths: ['./**/*.gql'],
        // Enable the Apollo Sandbox / Playground and introspection only outside production.
        playground: process.env.NODE_ENV !== 'production',
        introspection: process.env.NODE_ENV !== 'production',
        validationRules: [
          depthLimitRule(MAX_QUERY_DEPTH),
          complexityLimitRule(MAX_QUERY_COMPLEXITY),
        ],
        context: ({ req }: { req: unknown }) => ({
          req,
          loaders: createGraphqlLoaders(
            creditRepository,
            projectRepository,
            retirementRepository,
          ),
        }),
      }),
    }),
    // Provide TypeORM repositories needed by CreditResolver.
    TypeOrmModule.forFeature([
      CreditEntity,
      ProjectEntity,
      RetirementEntity,
      VerifierEntity,
    ]),
  ],
  providers: [CreditResolver],
  exports: [CreditResolver],
})
export class GraphqlModule {}
