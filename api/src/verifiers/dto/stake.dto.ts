import { ApiProperty } from '@nestjs/swagger';
import { StrKey } from '@stellar/stellar-sdk';
import {
  IsNotEmpty,
  IsString,
  Matches,
  ValidatorConstraint,
  ValidatorConstraintInterface,
  Validate,
} from 'class-validator';

@ValidatorConstraint({ name: 'isStellarContractId', async: false })
export class IsStellarContractIdConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return typeof value === 'string' && StrKey.isValidContract(value);
  }

  defaultMessage(): string {
    return 'tokenId must be a valid Stellar contract ID (C...)';
  }
}

export class DepositStakeDto {
  @ApiProperty({
    example: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    description: 'Stellar Asset Contract address for the stake token (C...)',
  })
  @IsString()
  @IsNotEmpty()
  @Validate(IsStellarContractIdConstraint)
  tokenId: string;

  @ApiProperty({
    example: '100000000',
    description: 'Stake amount in stroops (positive integer string)',
  })
  @IsString()
  @IsNotEmpty()
  @Matches(/^[1-9]\d*$/, {
    message: 'amount must be a positive integer string',
  })
  amount: string;

  @ApiProperty({
    example: '0',
    description: 'Replay-protection nonce (non-negative integer string)',
  })
  @IsString()
  @IsNotEmpty()
  @Matches(/^\d+$/, {
    message: 'nonce must be a non-negative integer string',
  })
  nonce: string;
}

export class WithdrawStakeDto {
  @ApiProperty({
    example: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    description: 'Stellar Asset Contract address for the stake token (C...)',
  })
  @IsString()
  @IsNotEmpty()
  @Validate(IsStellarContractIdConstraint)
  tokenId: string;

  @ApiProperty({
    example: '0',
    description: 'Replay-protection nonce (non-negative integer string)',
  })
  @IsString()
  @IsNotEmpty()
  @Matches(/^\d+$/, {
    message: 'nonce must be a non-negative integer string',
  })
  nonce: string;
}
