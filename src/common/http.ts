import {
  Catch,
  HttpException,
  Injectable,
  Logger,
  UnauthorizedException,
  type ArgumentsHost,
  type CallHandler,
  type CanActivate,
  type ExecutionContext,
  type ExceptionFilter,
  type NestInterceptor,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { map } from 'rxjs';
import { config } from '../config.js';
import { DatabaseService } from '../database/database.service.js';
import { BEARER_TOKEN, tokenDigest, verifyFileAccess } from './tokens.js';

/** 返回值包一层，让拦截器能同时写出 ETag 与数据作用域头。 */
export class Versioned<T> {
  constructor(
    readonly value: T,
    readonly revision: string,
    readonly userId?: number,
  ) {}
}

@Injectable()
export class RevisionInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(
      map((result: unknown) => {
        if (!(result instanceof Versioned)) return result;
        const response = context.switchToHttp().getResponse<Response>();
        response.setHeader('ETag', `"${result.revision}"`);
        if (result.userId !== undefined)
          response.setHeader(
            'X-Study-Pad-Data-Scope',
            `user:${result.userId}`,
          );
        return result.value;
      }),
    );
  }
}

/**
 * 第一层：全局共享密钥。用来挡住公网扫描器，
 * 它不是多用户安全边界（密钥会进 APK），真正的隔离靠 user_id + 会话。
 */
/** 照片下载路由：允许仅凭服务端签发的 exp/sig 通过，不带任何请求头。 */
const FILE_ROUTE = /^\/api\/files\/(\d+)\/?$/;

@Injectable()
export class ApiKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();

    // RN 的 <Image> 既带不了 Authorization，也带不了 X-API-Key。
    // 因此带有效签名的照片请求可以完全免头：签名由 API_KEY 用 HMAC 签发，
    // 已限定到具体 fileId 且带过期时间，密钥本身不出现在 URL 里。
    const match = FILE_ROUTE.exec(request.path ?? '');
    if (
      match &&
      verifyFileAccess(
        Number(match[1]),
        request.query.exp as string | undefined,
        request.query.sig as string | undefined,
        config.API_KEY,
      )
    ) {
      return true;
    }

    if (!config.API_KEY) return true;
    const provided = request.header('x-api-key') ?? '';
    const expected = Buffer.from(config.API_KEY);
    const received = Buffer.from(provided);
    if (
      expected.length !== received.length ||
      !timingSafeEqual(expected, received)
    ) {
      throw new UnauthorizedException('缺少或无效的 X-API-Key');
    }
    return true;
  }
}

export { tokenDigest };

/** 第二层：家长账号会话，解析出 user_id 供各接口按用户隔离数据。 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly db: DatabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const match = BEARER_TOKEN.exec(
      request.header('authorization') ?? '',
    );
    if (!match) throw new UnauthorizedException('请先登录');
    const [rows] = await this.db.pool.execute(
      `SELECT u.id, u.username
         FROM auth_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP(3)`,
      [tokenDigest(match[1])],
    );
    const user = (rows as { id: number; username: string }[])[0];
    if (!user) throw new UnauthorizedException('登录已过期，请重新登录');
    (request as Request & { studyUser?: { id: number } }).studyUser = {
      id: user.id,
    };
    return true;
  }
}

/** 从已鉴权的请求上取 user_id，避免每个控制器重复校验。 */
export function currentUserId(request: Request): number {
  const user = (request as Request & { studyUser?: { id: number } }).studyUser;
  if (!user) throw new UnauthorizedException('请先登录');
  return user.id;
}

/** multer 抛的是带 code 的裸 Error（MulterError），不是 HttpException。 */
function isUploadError(
  error: unknown,
): error is { code: string; message?: string } {
  return (
    error instanceof Error &&
    typeof (error as { code?: unknown }).code === 'string' &&
    (error as { name?: string }).name === 'MulterError'
  );
}

@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpErrorFilter.name);
  catch(error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const request = host.switchToHttp().getRequest<Request>();
    let status = 500;
    let details: Record<string, unknown> = { message: '服务器内部错误' };
    if (error instanceof HttpException) {
      status = error.getStatus();
      const body = error.getResponse();
      details =
        typeof body === 'string'
          ? { message: body }
          : (body as Record<string, unknown>);
    } else if (isUploadError(error)) {
      // multer 的超限错误是裸 Error，不映射就会掉进 500。
      const tooBig =
        error.code === 'LIMIT_FILE_SIZE' || error.code === 'LIMIT_FILE_COUNT';
      status = tooBig ? 413 : 400;
      details = {
        message: tooBig
          ? `照片超出限制：单张上限 ${Math.floor(config.MAX_PHOTO_BYTES / (1024 * 1024))} MB`
          : '上传未被正确接收，请重试',
      };
    } else {
      // 只记录方法名与驱动错误码：SQL 语句与参数里可能含孩子的答题内容与照片数据。
      const code = (error as { code?: string } | undefined)?.code;
      this.logger.error(
        `Request failed (${request.method} ${request.path}): ${code ?? 'unknown error'}`,
      );
    }
    response.status(status).json({
      ...details,
      statusCode: status,
      timestamp: new Date().toISOString(),
    });
  }
}
