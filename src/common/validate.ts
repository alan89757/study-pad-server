import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import {
  assertNoLedgerFields,
  parse,
  snapshotSchema,
  ValidationError,
  type SnapshotInput,
} from '../study/schemas.js';

function toBadRequest(error: unknown): never {
  if (error instanceof ValidationError)
    throw new BadRequestException({
      message: error.message,
      errors: error.issues,
    });
  throw error;
}

/** 校验载荷，失败时抛 400 并带上字段级中文提示。 */
export function validate<T>(schema: z.ZodType<T>, body: unknown): T {
  try {
    return parse(schema, body);
  } catch (error) {
    return toBadRequest(error);
  }
}

/**
 * 快照专用：先拒绝 points / sessions / errors / redemptions / bonusDates，
 * 再做结构校验。两道都必须落到 400，不能漏成 500。
 */
export function validateSnapshot(body: unknown): SnapshotInput {
  try {
    assertNoLedgerFields(body);
    return parse(snapshotSchema, body);
  } catch (error) {
    return toBadRequest(error);
  }
}
