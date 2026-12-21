import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { parse, ValidationError } from '../study/schemas.js';

/**
 * 校验载荷，失败时抛 400 并带上字段级中文提示。
 * 统一走这里，避免每个控制器重复 try/catch。
 */
export function validate<T>(schema: z.ZodType<T>, body: unknown): T {
  try {
    return parse(schema, body);
  } catch (error) {
    if (error instanceof ValidationError)
      throw new BadRequestException({
        message: error.message,
        errors: error.issues,
      });
    throw error;
  }
}
