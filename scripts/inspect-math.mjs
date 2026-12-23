import 'dotenv/config';
import mysql from 'mysql2/promise';
import { dbSsl } from './db-utils.mjs';

/** 只读核对：数学链路这一轮在业务库里到底落了什么。 */
const options = {
  host: process.env.DB_HOST ?? '127.0.0.1',
  port: Number(process.env.DB_PORT ?? 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  ssl: dbSsl,
  allowPublicKeyRetrieval: process.env.DB_SSL === 'disabled',
  charset: 'utf8mb4',
};
const conn = await mysql.createConnection(options);
const show = async (label, sql, params = []) => {
  const [rows] = await conn.execute(sql, params);
  console.log(`\n--- ${label} ---`);
  console.table(rows);
};

await show(
  'paper_submissions',
  `SELECT s.id, p.code AS paper, s.submission_id, s.correct, s.total, s.skipped,
          s.graded_date, JSON_LENGTH(s.results) AS result_items
     FROM paper_submissions s JOIN papers p ON p.id = s.paper_id
    ORDER BY s.id DESC LIMIT 5`,
);
await show(
  'papers',
  `SELECT code, course, grade, volume, unit, question_count, status, drawn_date
     FROM papers ORDER BY id DESC LIMIT 6`,
);
await show(
  'study_sessions(math)',
  `SELECT id, date, content_id, title, subject, skill, correct, total,
          short_total, short_passed
     FROM study_sessions WHERE subject = 'math' ORDER BY id DESC LIMIT 5`,
);
await show(
  'study_errors(math)',
  `SELECT id, subject, question_code, question_kind, skill, answer_index,
          acceptable, LEFT(prompt, 18) AS prompt
     FROM study_errors WHERE subject = 'math' ORDER BY id DESC LIMIT 5`,
);
await show(
  '积分账本是否被交卷动过（应无 paper 相关 ref_id）',
  `SELECT ref_id, delta, reason FROM study_point_events
    WHERE ref_id LIKE '%math\\_4\\_1%' OR reason = 'paper_done' ORDER BY id DESC LIMIT 5`,
);
await conn.end();
