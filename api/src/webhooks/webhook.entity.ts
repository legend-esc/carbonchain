import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { WebhookFilterCriteria } from './webhook-filter.service';

/**
 * Durable store for registered webhooks. Replaces the in-memory
 * CacheService-backed Map in WebhooksService so registrations survive
 * restarts and stay consistent across pods.
 */
@Entity('webhooks')
export class WebhookEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  url: string;

  @Column('text', { array: true })
  events: string[];

  @Index()
  @Column({ default: true })
  active: boolean;

  @CreateDateColumn()
  createdAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  lastTriggeredAt?: Date;

  @Column({ default: 0 })
  failureCount: number;

  /**
   * HMAC secret used to sign webhook deliveries. Excluded from default
   * selects so it is only returned once (at registration or rotation).
   * Raw SQL queries bypass TypeORM's select rules, so delivery signing
   * can still read it explicitly.
   */
  @Column({ type: 'text', select: false })
  secret: string;

  /**
   * #1307 / #1553 — Optional event filter criteria stored as JSONB.
   */
  @Column({ name: 'filter_criteria', type: 'jsonb', nullable: true })
  filterCriteria?: WebhookFilterCriteria | null;
}
