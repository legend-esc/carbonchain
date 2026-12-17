import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsString } from 'class-validator';

export class CheckRevocationsDto {
  @ApiProperty({ type: [String], description: 'Token JTIs to check' })
  @IsArray()
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  jtis: string[];
}
