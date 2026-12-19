import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Migration: AddWebhookFilterCriteria
 *
 * #1553 / #1307 — Adds the `filter_criteria` (JSONB) column to `webhooks`
 * so `WebhooksService.registerWebhook` and `triggerWebhooks` can persist and
 * evaluate event filter criteria on a fresh database.
 */
export class AddWebhookFilterCriteria1793286700000
  implements MigrationInterface
{
  name = 'AddWebhookFilterCriteria1793286700000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "webhooks"
        ADD COLUMN IF NOT EXISTS "filter_criteria" JSONB;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "webhooks"
        DROP COLUMN IF EXISTS "filter_criteria";
    `);
  }
}
