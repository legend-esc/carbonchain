import { Entity, PrimaryColumn, Column, Index } from 'typeorm';
import { CreditStatus } from '../../../shared';

@Entity('credits')
@Index('idx_credits_status_methodology_geography', [
  'status',
  'methodology',
  'geography',
])
@Index('idx_credits_owner_address', ['owner'])
@Index('idx_credits_vintage_year', ['vintageYear'])
@Index('idx_credits_project_id', ['projectId'])
@Index('idx_credits_issued_at_id', ['issuedAt', 'id'])
export class CreditEntity {
  @PrimaryColumn()
  id: string;

  @Column()
  projectId: string;

  @Column()
  issuer: string;

  @Column()
  owner: string;

  @Column()
  vintageYear: number;

  @Column()
  methodology: string;

  @Column()
  geography: string;

  @Column()
  tonnes: string;

  @Column()
  ipfsHash: string;

  @Column({ type: 'varchar' })
  status: CreditStatus;

  @Column({ type: 'bigint' })
  issuedAt: number;
}
