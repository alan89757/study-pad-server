import 'dotenv/config';
import { readFileSync } from 'node:fs';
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
    /**
     * MySQL 8.4 默认 caching_sha2_password：非 TLS 连接的首次认证需要
     * 向服务端索取 RSA 公钥，mysql2 默认拒绝（PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED）。
     * 服务端认证缓存会在 MySQL 重启后清空，因此"重启即断连"是真实风险，
     * 必须默认走 TLS，而不是靠 allowPublicKeyRetrieval 绕过。
     */
    DB_SSL: z.enum(['preferred', 'required', 'disabled']).default('preferred'),
    // DB_SSL=required 时提供 CA 证书路径（如阿里云 RDS 的 ApsaraDB 证书）。
    DB_SSL_CA: z.string().default(''),
    // 5173 是录题网页（study-pad-web）的 Vite dev server 默认端口。
    // 生产走同源部署，由 Nginx 反代，不依赖这里的白名单。
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:8081,http://localhost:5173'),
    API_KEY: z.string().default(''),
    // 首个管理员账号由部署方提供，代码里不存在任何默认口令。
    ADMIN_USERNAME: z.string().default(''),
    ADMIN_PASSWORD: z.string().default(''),
    UPLOAD_DIR: z.string().default('uploads'),
    MAX_PHOTO_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .default(8 * megabyte),
    MAX_TOTAL_PHOTO_BYTES: z.coerce
      .number()
      .int()
      .min(megabyte)
      .default(1536 * megabyte),
    MAX_PHOTO_COUNT: z.coerce.number().int().min(1).default(200),
    // 照片签名链接有效期（给 <Image> 用）。默认 6 小时。
    FILE_URL_TTL_SECONDS: z.coerce.number().int().min(60).default(21600),
    // ---------------------------------------------------------------- 抽卷
    // 三个默认值都来自录题功能的设计确认，改环境变量即可调整，不必改代码。
    /** 一张卷默认抽多少题。 */
    DRAW_LIMIT: z.coerce.number().int().min(1).max(100).default(10),
    /** 最近 N 天出现在卷里的题不再抽，避免孩子反复做到同一题。0 = 不排除。 */
    DRAW_NO_REPEAT_DAYS: z.coerce.number().int().min(0).max(90).default(7),
    /** 可用题少于这个数就报「题库不足」，而不是硬凑一张残缺卷。 */
    DRAW_MIN_QUESTIONS: z.coerce.number().int().min(1).max(100).default(3),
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
        message:
          '生产环境 UPLOAD_DIR 必须是绝对路径（重新部署不应覆盖上传目录）',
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
  /**
   * mysql2 的 ssl 选项：
   *   preferred → 加密但不校验自签证书（本机 / 同机 ECS 默认）
   *   required  → 校验证书，需配 DB_SSL_CA（云上 RDS 建议）
   *   disabled  → 不加密，此时必须允许公钥索取才能首次登录
   */
  dbSsl:
    result.data.DB_SSL === 'disabled'
      ? undefined
      : result.data.DB_SSL === 'required'
        ? {
            rejectUnauthorized: true,
            ...(result.data.DB_SSL_CA
              ? { ca: readCa(result.data.DB_SSL_CA) }
              : {}),
          }
        : { rejectUnauthorized: false },
  allowPublicKeyRetrieval: result.data.DB_SSL === 'disabled',
};

function readCa(path: string): string {
  return readFileSync(path, 'utf8');
}
export type AppConfig = typeof config;
