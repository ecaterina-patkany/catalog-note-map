// Catalog Note service (MAP project, theme 3): common contract, student/grade routes,
// reports and the protected /admin/stats route. All state lives in the in-memory Store;
// when an object store is configured (src/storage.ts) every change is also saved there.

import { createHash, timingSafeEqual } from 'node:crypto';

import express, {
  type ErrorRequestHandler,
  type Express,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

import { PersistenceError, type Persistence, type Snapshot } from './storage.js';

export const APP_NAME = 'catalog-note-map';
export const APP_VERSION = '0.1.0';

const startedAt = process.hrtime.bigint();

export const MAX_GRADES_PER_SUBJECT = 5;
const MIN_GRADE = 1;
const MAX_GRADE = 10;
const MAX_SUBJECT_LENGTH = 100;

export interface Student {
  id: number;
  name: string;
  group: string;
}

export interface Grade {
  id: number;
  student_id: number;
  subject: string;
  grade: number;
}

/**
 * Holds the application data in memory.
 * Without a configured object store, everything is lost when the container restarts.
 */
export class Store {
  nextStudentId = 1;
  nextGradeId = 1;
  students = new Map<number, Student>();
  grades: Grade[] = [];

  reset(): void {
    this.nextStudentId = 1;
    this.nextGradeId = 1;
    this.students.clear();
    this.grades = [];
  }

  toSnapshot(): Snapshot {
    return {
      nextStudentId: this.nextStudentId,
      nextGradeId: this.nextGradeId,
      students: [...this.students.values()],
      grades: [...this.grades],
    };
  }

  restore(snapshot: Snapshot): void {
    this.nextStudentId = snapshot.nextStudentId;
    this.nextGradeId = snapshot.nextGradeId;
    this.students = new Map(snapshot.students.map((student) => [student.id, student]));
    this.grades = [...snapshot.grades];
  }
}

export const store = new Store();

function env(key: string, fallback: string): string {
  return process.env[key] || fallback;
}

// The contract asks for the short SHA; CI passes the full 40-character one.
function shortCommit(): string {
  return env('APP_COMMIT', 'dev').slice(0, 7);
}

/**
 * Average of integer grades rounded to 2 decimals, half up.
 * Works on integers only, so 0.125 style ties are exact (floating point would not be).
 */
export function roundedAverage(values: number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((total, value) => total + value, 0);
  const count = values.length;
  return Math.floor((200 * sum + count) / (2 * count)) / 100;
}

function sendError(res: Response, status: number, error: string, message: string): void {
  res.status(status).json({ error, message });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

// Hash both sides first so the comparison has a fixed length and runs in constant time.
function safeEqual(a: string, b: string): boolean {
  const hash = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(hash(a), hash(b));
}

/**
 * HTTP Basic check against ADMIN_USER / ADMIN_PASSWORD, read on every request.
 * There are no defaults: if either variable is unset, nobody gets in.
 */
function isAdmin(req: Request): boolean {
  const expectedUser = process.env.ADMIN_USER;
  const expectedPassword = process.env.ADMIN_PASSWORD;
  if (!expectedUser || !expectedPassword) return false;

  const header = req.headers.authorization;
  if (typeof header !== 'string' || !/^basic /i.test(header)) return false; // auth scheme names are case-insensitive

  const decoded = Buffer.from(header.slice('Basic '.length), 'base64').toString('utf8');
  const separator = decoded.indexOf(':'); // the password may itself contain ':'
  if (separator < 0) return false;

  const userOk = safeEqual(decoded.slice(0, separator), expectedUser);
  const passwordOk = safeEqual(decoded.slice(separator + 1), expectedPassword);
  return userOk && passwordOk;
}

function uptimeSeconds(): number {
  return Number((process.hrtime.bigint() - startedAt) / 1_000_000_000n);
}

export interface AppOptions {
  /** Where to save the catalog after every change. Omit to keep data in memory only. */
  persistence?: Persistence | null;
}

export function createApp(options: AppOptions = {}): Express {
  const persistence = options.persistence ?? null;
  const app = express();
  app.use(express.json());

  // Changes run one at a time, each including its save. Otherwise two requests could write
  // their snapshots to the bucket out of order, or one could roll back the other's change.
  let queueTail: Promise<void> = Promise.resolve();
  function exclusive(task: () => Promise<void>): Promise<void> {
    const run = queueTail.then(task);
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Applies a change in memory and saves it. If the save fails, the change is undone. */
  async function commit<T>(apply: () => T): Promise<T> {
    const before = store.toSnapshot();
    const result = apply();
    if (persistence) {
      try {
        await persistence.save(store.toSnapshot());
      } catch (err) {
        store.restore(before);
        throw new PersistenceError(err);
      }
    }
    return result;
  }

  /** Wraps a route that changes data: serialized, and errors go to the error handlers. */
  function mutating(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
    return (req, res, next) => {
      exclusive(() => handler(req, res)).catch(next);
    };
  }

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', uptime_seconds: uptimeSeconds() });
  });

  app.get('/version', (_req: Request, res: Response) => {
    res.json({
      app: APP_NAME,
      version: APP_VERSION,
      commit: shortCommit(),
      built_at: env('APP_BUILT_AT', 'unknown'),
    });
  });

  app.post('/students', mutating(async (req: Request, res: Response) => {
    const body: unknown = req.body;
    if (!isPlainObject(body) || !isNonEmptyString(body.name) || !isNonEmptyString(body.group)) {
      sendError(res, 400, 'validation', 'name and group are required non-empty strings');
      return;
    }
    const name = body.name.trim();
    const group = body.group.trim();
    const student = await commit(() => {
      const created: Student = { id: store.nextStudentId++, name, group };
      store.students.set(created.id, created);
      return created;
    });
    res.status(201).json(student);
  }));

  app.get('/students', (_req: Request, res: Response) => {
    const students = [...store.students.values()].sort((a, b) => {
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      return a.id - b.id;
    });
    res.json(students);
  });

  app.post('/grades', mutating(async (req: Request, res: Response) => {
    const body: unknown = req.body;
    if (!isPlainObject(body)) {
      sendError(res, 400, 'validation', 'student_id, subject and grade are required');
      return;
    }
    const { student_id: studentId, grade } = body;
    // Surrounding whitespace is not part of the subject: "MAP " and "MAP" are the same subject.
    const subject = typeof body.subject === 'string' ? body.subject.trim() : body.subject;
    if (typeof studentId !== 'number' || !Number.isInteger(studentId)) {
      sendError(res, 400, 'validation', 'student_id must be an integer');
      return;
    }
    if (
      typeof subject !== 'string' ||
      subject.length < 1 ||
      subject.length > MAX_SUBJECT_LENGTH
    ) {
      sendError(res, 400, 'validation', `subject must be 1-${MAX_SUBJECT_LENGTH} characters`);
      return;
    }
    if (
      typeof grade !== 'number' ||
      !Number.isInteger(grade) ||
      grade < MIN_GRADE ||
      grade > MAX_GRADE
    ) {
      sendError(res, 400, 'validation', `grade must be an integer between ${MIN_GRADE} and ${MAX_GRADE}`);
      return;
    }
    if (!store.students.has(studentId)) {
      sendError(res, 404, 'not_found', 'student does not exist');
      return;
    }
    const sameSubject = store.grades.filter(
      (entry) => entry.student_id === studentId && entry.subject === subject,
    );
    if (sameSubject.length >= MAX_GRADES_PER_SUBJECT) {
      sendError(
        res,
        409,
        'conflict',
        `a student can have at most ${MAX_GRADES_PER_SUBJECT} grades per subject`,
      );
      return;
    }
    const created = await commit(() => {
      const entry: Grade = {
        id: store.nextGradeId++,
        student_id: studentId,
        subject,
        grade,
      };
      store.grades.push(entry);
      return entry;
    });
    res.status(201).json(created);
  }));

  app.get('/students/:id/grades', (req: Request, res: Response) => {
    const id = /^\d+$/.test(req.params.id) ? Number(req.params.id) : NaN;
    if (!store.students.has(id)) {
      sendError(res, 404, 'not_found', 'student does not exist');
      return;
    }
    const grades = store.grades.filter((entry) => entry.student_id === id);
    res.json({ grades, average: roundedAverage(grades.map((entry) => entry.grade)) });
  });

  app.get('/report', (req: Request, res: Response) => {
    const rawSubject = req.query.subject;
    const subject = typeof rawSubject === 'string' ? rawSubject.trim() : rawSubject;
    if (typeof subject !== 'string' || subject.length < 1 || subject.length > MAX_SUBJECT_LENGTH) {
      sendError(res, 400, 'validation', `subject is required, 1-${MAX_SUBJECT_LENGTH} characters`);
      return;
    }
    const values = store.grades.filter((entry) => entry.subject === subject).map((entry) => entry.grade);
    res.json({
      subject,
      average: roundedAverage(values),
      // reduce instead of Math.min(...values): spreading a huge array can overflow the call stack.
      min: values.length ? values.reduce((a, b) => Math.min(a, b)) : null,
      max: values.length ? values.reduce((a, b) => Math.max(a, b)) : null,
      count: values.length,
    });
  });

  app.get('/admin/stats', (req: Request, res: Response) => {
    if (!isAdmin(req)) {
      res.set('WWW-Authenticate', 'Basic realm="admin"');
      sendError(res, 401, 'unauthorized', 'valid admin credentials are required');
      return;
    }
    const values = store.grades.map((entry) => entry.grade);
    res.json({
      students: store.students.size,
      grades: store.grades.length,
      subjects: new Set(store.grades.map((entry) => entry.subject)).size,
      average: roundedAverage(values),
    });
  });

  app.post('/reset', mutating(async (_req: Request, res: Response) => {
    await commit(() => store.reset());
    res.status(204).send();
  }));

  app.get('/', (_req: Request, res: Response) => {
    res.type('html').send(
      `<!DOCTYPE html>
<html lang="ro">
  <head><meta charset="utf-8"><title>${APP_NAME}</title></head>
  <body>
    <h1>${APP_NAME}</h1>
    <p>Autor: Patkany Ecaterina, grupa 2.1</p>
    <p>Tema: 3</p>
    <p>Versiune: ${APP_VERSION}, commit ${shortCommit()}</p>
  </body>
</html>
`);
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'not_found', message: 'route does not exist' });
  });

  // Malformed JSON bodies must follow the standard error format too.
  const jsonErrorHandler: ErrorRequestHandler = (err, _req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      sendError(res, 400, 'validation', 'request body is not valid JSON');
      return;
    }
    next(err);
  };
  app.use(jsonErrorHandler);

  // Last resort: anything else (e.g. a body over the size limit) still uses the standard format.
  const fallbackErrorHandler: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof PersistenceError) {
      sendError(res, 500, 'internal', 'could not save data to the object store');
      return;
    }
    const isClientError = typeof err?.status === 'number' && err.status >= 400 && err.status < 500;
    if (isClientError) {
      sendError(res, 400, 'validation', 'request could not be processed');
    } else {
      sendError(res, 500, 'internal', 'unexpected server error');
    }
  };
  app.use(fallbackErrorHandler);

  return app;
}
