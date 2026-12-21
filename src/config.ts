import 'dotenv/config';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

const identifier = /^[a-zA-Z0-9_]+$/;
const megabyte = 1024 * 1024;

const schema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    DB_HOST: z.string().default('127.0.0.1'),
    DB_PORT: z.coerce.number().int().min(1).max(65535).default(3306),
    DB_USER: z.string().min(1),
    DB_PASSWORD: z.string().min(1),
    DB_NAME: z.string().regex(identifier),
    CORS_ORIGINS: z.string().default('http://localhost:8081'),
    API_KEY: z.string().default(''),
    // 首个管理员账号由部署方提供，代码里不存在任何默认口令。
    ADMIN_USERNAME: z.string().default(''),
    ADMIN_PASSWORD: z.string().default(''),
    UPLOAD_DIR: z.string().default('uploads'),
    MAX_PHOTO_BYTES: z.coerce.number().int().min(1024).default(8 * megabyte),
    MAX_TOTAL_PHOTO_BYTES: z.coerce
      .number()
      .int()
      .min(megabyte)
      .default(1536 * megabyte),
    MAX_PHOTO_COUNT: z.coerce.number().int().min(1).default(200),
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV !== 'production') return;
    // 生产环境一律收紧，缺项就让进程起不来，而不是悄悄降级运行。
    if (value.API_KEY.length < 32)
      ctx.addIssue({
        code: 'custom',
        path: ['API_KEY'],
        message: '生产环境 API_KEY 至少 32 个字符',
      });
    if (!value.ADMIN_USERNAME)
      ctx.addIssue({
        code: 'custom',
        path: ['ADMIN_USERNAME'],
        message: '生产环境必须提供 ADMIN_USERNAME',
      });
    if (value.ADMIN_PASSWORD.length < 8)
      ctx.addIssue({
        code: 'custom',
        path: ['ADMIN_PASSWORD'],
        message: '生产环境 ADMIN_PASSWORD 至少 8 个字符',
      });
    if (!isAbsolute(value.UPLOAD_DIR))
      ctx.addIssue({
        code: 'custom',
        path: ['UPLOAD_DIR'],
        message: '生产环境 UPLOAD_DIR 必须是绝对路径（重新部署不应覆盖上传目录）',
      });
  });

const result = schema.safeParse(process.env);
if (!result.success) {
  // 启动错误里绝不包含任何环境变量取值，只列键名。
  throw new Error(
    `环境变量配置无效：${result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ')}`,
  );
}

export const config = {
  ...result.data,
  corsOrigins: result.data.CORS_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
};
export type AppConfig = typeof config;
