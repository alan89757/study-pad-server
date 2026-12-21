import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json } from 'express';
import { AppModule } from './app.module.js';
import { config } from './config.js';
import { HttpErrorFilter, RevisionInterceptor } from './common/http.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  // 照片走 multipart 独立接口，所以 JSON 上限只需容纳快照本身。
  app.use(json({ limit: '4mb' }));
  app.setGlobalPrefix('api');
  app.useGlobalFilters(new HttpErrorFilter());
  app.useGlobalInterceptors(new RevisionInterceptor());
  app.enableShutdownHooks();
  app.enableCors({
    origin: config.corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'If-Match', 'X-API-Key', 'Authorization'],
    exposedHeaders: ['ETag', 'X-Study-Pad-Data-Scope'],
  });

  const swagger = new DocumentBuilder()
    .setTitle('Study Pad API')
    .setDescription(
      '小步学习后端：快照、练习记录、错题本、照片与统计派生。' +
        '除 /health 与 /auth/login 外均需 X-API-Key 与 Bearer 会话，数据按账号隔离。',
    )
    .setVersion('1.0.0')
    .addApiKey({ type: 'apiKey', in: 'header', name: 'X-API-Key' }, 'apiKey')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, swagger);
  document.openapi = '3.1.0';
  SwaggerModule.setup('api/docs', app, document, {
    jsonDocumentUrl: '/api/docs-json',
  });

  await app.listen(config.PORT, config.HOST);
}
await bootstrap();
