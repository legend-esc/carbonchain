import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, Matches } from 'class-validator';

export class AddAllowlistEntryDto {
  @ApiProperty({
    description:
      'IP address or CIDR range to allow (e.g. "10.0.0.1" or "192.168.0.0/24")',
    example: '192.168.0.0/24',
  })
  @IsString()
  @IsNotEmpty()
  @Matches(
    /^(?:\d{1,3}\.){3}\d{1,3}(?:\/(?:[0-9]|[12]\d|3[0-2]))?$|^[0-9a-fA-F:]+(?:\/(?:[0-9]|[1-9]\d|1[01]\d|12[0-8]))?$/,
    {
      message:
        'cidr must be a valid IPv4/IPv6 address or CIDR range (e.g. "10.0.0.1" or "192.168.0.0/24")',
    },
  )
  cidr: string;
}
