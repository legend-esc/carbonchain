import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  Min,
  ValidateNested,
} from 'class-validator';
import type { WebhookFilterCriteria } from '../webhook-filter.service';

export class WebhookFilterCriteriaDto implements WebhookFilterCriteria {
  @ApiPropertyOptional({
    type: [String],
    description: 'Allow only events whose methodology matches one of these',
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  methodologies?: string[];

  @ApiPropertyOptional({
    type: Number,
    description: 'Minimum tonnes_retired / tonnes threshold',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  min_tonnes?: number;

  @ApiPropertyOptional({
    type: [String],
    description: 'Allow only these event types',
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  event_types?: string[];
}

export class RegisterWebhookDto {
  @ApiProperty({
    example: 'https://example.com/webhook',
    description: 'Destination webhook URL',
  })
  @IsUrl({ require_tld: false, require_protocol: true })
  url: string;

  @ApiProperty({
    type: [String],
    example: ['credit_submitted'],
    description: 'Event types to subscribe to',
  })
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  events: string[];

  @ApiPropertyOptional({
    type: () => WebhookFilterCriteriaDto,
    description: 'Optional delivery filter criteria',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => WebhookFilterCriteriaDto)
  filterCriteria?: WebhookFilterCriteriaDto;
}
