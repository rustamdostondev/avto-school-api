import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  ValidateIf,
} from 'class-validator';
import { EXAM_QUESTION_COUNTS } from '../exam.constants';

export class StartExamDto {
  @ApiProperty({
    example: 'SUBJECT',
    description: 'Type of exam',
    enum: ['SUBJECT', 'TICKET', 'RANDOM'],
  })
  @IsEnum(['SUBJECT', 'TICKET', 'RANDOM'])
  @IsNotEmpty()
  type: 'SUBJECT' | 'TICKET' | 'RANDOM';

  @ApiProperty({
    example: 'subject-id-123',
    description: 'Subject ID for the exam (required for SUBJECT type)',
    required: false,
  })
  @ValidateIf((o) => o.type === 'SUBJECT')
  @IsString()
  @IsNotEmpty()
  @IsOptional()
  subjectId?: string;

  @ApiProperty({
    example: 'ticket-id-123',
    description: 'Ticket ID for the exam (required for TICKET type)',
    required: false,
  })
  @ValidateIf((o) => o.type === 'TICKET')
  @IsString()
  @IsNotEmpty()
  @IsOptional()
  ticketId?: string;

  @ApiProperty({
    example: 20,
    enum: EXAM_QUESTION_COUNTS,
    description: 'Number of questions for RANDOM exam (default 20)',
    required: false,
  })
  @IsOptional()
  @Type(() => Number)
  @IsIn([...EXAM_QUESTION_COUNTS])
  questionCount?: number;

  @ApiProperty({
    example: false,
    description: 'RANDOM: do not resume the unfinished exam, always start a new one',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  forceNew?: boolean;
}
