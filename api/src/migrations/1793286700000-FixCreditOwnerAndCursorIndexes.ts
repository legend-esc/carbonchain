import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Migration: FixCreditOwnerAndCursorIndexes (#1526)
 *
 * - Fixes `idx_credits_owner_address` to index `owner` instead of `issuer`.
 * - Ensures `idx_credits_project_id` exists on `project_id`.
 * - Adds composite keyset pagination index `idx_credits_issued_at_id` on
 *   `(issued_at, id)` for `findByFilterCursor`.
 *
 * Run:  npx typeorm migration:run -d src/data-source.ts
 * Undo: npx typeorm migration:revert -d src/data-source.ts
 */
export class FixCreditOwnerAndCursorIndexes1793286700000 implements MigrationInterface {
  name = 'FixCreditOwnerAndCursorIndexes1793286700000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_credits_owner_address";`,
    );
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_credits_owner_address"
        ON "credits" ("owner");
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_credits_project_id"
        ON "credits" ("project_id");
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_credits_issued_at_id"
        ON "credits" ("issued_at", "id");
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_credits_issued_at_id";`);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_credits_owner_address";`,
    );
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_credits_owner_address"
        ON "credits" ("issuer");
    `);
  }
}
