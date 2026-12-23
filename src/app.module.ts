import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AppController } from './app.controller.js';
import { AuthController } from './auth/auth.controller.js';
import { AuthService } from './auth/auth.service.js';
import { ApiKeyGuard } from './common/http.js';
import { DatabaseService } from './database/database.service.js';
import { QuestionController } from './question/question.controller.js';
import { PapersService } from './question/papers.service.js';
import { QuestionsService } from './question/questions.service.js';
import { ErrorsService } from './study/errors.service.js';
import { FilesController } from './study/files.controller.js';
import { StudyController } from './study/study.controller.js';
import { StudyService } from './study/study.service.js';

@Module({
  controllers: [
    AppController,
    AuthController,
    StudyController,
    FilesController,
    QuestionController,
  ],
  providers: [
    DatabaseService,
    AuthService,
    StudyService,
    ErrorsService,
    QuestionsService,
    PapersService,
    // 第一层守卫：所有路由先过 X-API-Key，SessionGuard 在各控制器上按需叠加。
    { provide: APP_GUARD, useClass: ApiKeyGuard },
  ],
})
export class AppModule {}
