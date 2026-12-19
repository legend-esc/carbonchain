import {
  IsString,
  IsNotEmpty,
  IsNumberString,
  IsInt,
  IsPositive,
  IsHexadecimal,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class MrvWebhookDto {
  @ApiProperty({
    description: 'Oracle Stellar public key (G... address)',
    example: 'GABCDE...',
  })
  @IsString()
  @IsNotEmpty()
  oraclePublicKey: string;

  @ApiProperty({
    description: 'Project identifier',
    example: 'PROJ-001',
  })
  @IsString()
  @IsNotEmpty()
  projectId: string;

  @ApiProperty({
    description: 'Tonnes sequestered (as string for BigInt safety)',
    example: '1000000',
  })
  @IsNumberString({ no_symbols: true })
  @IsNotEmpty()
  tonnesSequestered: string;

  @ApiProperty({
    description:
      'Unix timestamp in seconds; must be within 300s of server time',
    example: 1735689600,
  })
  @IsInt()
  @IsPositive()
  timestamp: number;

  @ApiProperty({
    description: 'Unique per-request nonce for replay protection',
    example: 'a1b2c3d4',
  })
  @IsString()
  @IsNotEmpty()
  nonce: string;

  @ApiProperty({
    description:
      'HMAC-SHA256 hex signature of `${oraclePublicKey}:${projectId}:${tonnesSequestered}:${timestamp}:${nonce}` signed with ORACLE_WEBHOOK_SECRET',
    example: 'deadbeef...',
  })
  @IsString()
  @IsNotEmpty()
  @IsHexadecimal()
  signature: string;
}
