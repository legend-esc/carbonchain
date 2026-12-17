import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

export class UnlockAccountDto {
  @ApiProperty({ description: 'Stellar account address to unlock' })
  @IsString()
  @IsNotEmpty()
  account: string;
}
