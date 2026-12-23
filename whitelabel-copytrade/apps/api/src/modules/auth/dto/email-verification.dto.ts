import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';

export class ConfirmEmailVerificationDto {
  @ApiProperty({ description: 'Single-use token from the verification link.' })
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{40,128}$/)
  token!: string;
}
