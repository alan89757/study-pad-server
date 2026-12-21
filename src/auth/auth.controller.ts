import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { currentUserId, SessionGuard } from '../common/http.js';
import { validate } from '../common/validate.js';
import { loginSchema } from '../study/schemas.js';
import { AuthService } from './auth.service.js';

@ApiTags('账号')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('login')
  @HttpCode(200)
  @ApiHeader({ name: 'x-api-key', description: '全局共享密钥' })
  @ApiOperation({ summary: '用户名密码登录，返回七天有效的会话' })
  login(@Body() body: unknown) {
    const input = validate(loginSchema, body);
    return this.auth.login(input.username, input.password);
  }

  @UseGuards(SessionGuard)
  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: '读取当前登录账号' })
  me(@Req() request: Request) {
    return this.auth.me(currentUserId(request));
  }

  @UseGuards(SessionGuard)
  @Post('logout')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({ summary: '撤销当前会话' })
  logout(@Req() request: Request) {
    return this.auth.logout(request.header('authorization'));
  }
}
