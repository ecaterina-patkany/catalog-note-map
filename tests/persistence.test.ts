import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { S3Client } from '@aws-sdk/client-s3';

import { createApp, store } from '../src/app.js';
import {
  S3Persistence,
  SNAPSHOT_KEY,
  parseSnapshot,
  persistenceFromEnv,
  type Persistence,
  type Snapshot,
} from '../src/storage.js';

/** Keeps the snapshot in memory, like a bucket would, and can be told to fail or be slow. */
class FakePersistence implements Persistence {
  saved: string | null = null;
  saveCount = 0;
  failSaves = false;
  delayMs = 0;

  async load(): Promise<Snapshot | null> {
    return this.saved === null ? null : parseSnapshot(JSON.parse(this.saved));
  }

  async save(snapshot: Snapshot): Promise<void> {
    if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.failSaves) throw new Error('bucket unreachable');
    this.saveCount += 1;
    this.saved = JSON.stringify(snapshot);
  }
}

/** Simulates a container restart: memory is wiped, then the app reloads what was saved. */
async function restart(persistence: Persistence): Promise<void> {
  store.reset();
  const snapshot = await persistence.load();
  if (snapshot) store.restore(snapshot);
}

describe('persistence across restarts', () => {
  let fake: FakePersistence;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    store.reset();
    fake = new FakePersistence();
    app = createApp({ persistence: fake });
  });

  it('students and grades survive a restart, with every field', async () => {
    await request(app).post('/students').send({ name: 'Ion Popescu', group: '1B' });
    await request(app).post('/students').send({ name: 'Ana Pop', group: '1A' });
    await request(app).post('/grades').send({ student_id: 1, subject: 'MAP', grade: 9 });
    await request(app).post('/grades').send({ student_id: 1, subject: 'MAP', grade: 10 });

    await restart(fake);

    const students = await request(app).get('/students');
    expect(students.body).toEqual([
      { id: 2, name: 'Ana Pop', group: '1A' },
      { id: 1, name: 'Ion Popescu', group: '1B' },
    ]);
    const grades = await request(app).get('/students/1/grades');
    expect(grades.body).toEqual({
      grades: [
        { id: 1, student_id: 1, subject: 'MAP', grade: 9 },
        { id: 2, student_id: 1, subject: 'MAP', grade: 10 },
      ],
      average: 9.5,
    });
    const report = await request(app).get('/report').query({ subject: 'MAP' });
    expect(report.body).toEqual({ subject: 'MAP', average: 9.5, min: 9, max: 10, count: 2 });
  });

  it('id numbering continues after a restart instead of starting over', async () => {
    await request(app).post('/students').send({ name: 'Ion', group: '1B' });
    await request(app).post('/grades').send({ student_id: 1, subject: 'MAP', grade: 9 });
    await restart(fake);

    const student = await request(app).post('/students').send({ name: 'Ana', group: '1A' });
    const grade = await request(app).post('/grades').send({ student_id: 2, subject: 'MAP', grade: 8 });
    expect(student.body.id).toBe(2);
    expect(grade.body.id).toBe(2);
  });

  it('the limit of 5 grades per subject still applies to restored grades', async () => {
    await request(app).post('/students').send({ name: 'Ion', group: '1B' });
    for (let i = 0; i < 5; i++) {
      await request(app).post('/grades').send({ student_id: 1, subject: 'MAP', grade: 8 });
    }
    await restart(fake);
    const sixth = await request(app).post('/grades').send({ student_id: 1, subject: 'MAP', grade: 8 });
    expect(sixth.status).toBe(409);
  });

  it('reset is saved too: an emptied catalog stays empty after a restart', async () => {
    await request(app).post('/students').send({ name: 'Ion', group: '1B' });
    await request(app).post('/reset');
    await restart(fake);
    expect((await request(app).get('/students')).body).toEqual([]);
    const created = await request(app).post('/students').send({ name: 'Ana', group: '1A' });
    expect(created.body.id).toBe(1);
  });

  it('starts empty when nothing has been saved yet', async () => {
    await restart(fake);
    expect((await request(app).get('/students')).body).toEqual([]);
  });

  it('rejected requests are not saved', async () => {
    await request(app).post('/students').send({ name: '', group: '1B' });
    await request(app).post('/grades').send({ student_id: 99, subject: 'MAP', grade: 9 });
    expect(fake.saveCount).toBe(0);
  });

  it('saves before answering, so a restart right after the response loses nothing', async () => {
    fake.delayMs = 30;
    await request(app).post('/students').send({ name: 'Ion', group: '1B' });
    expect(fake.saveCount).toBe(1);
  });

  it('concurrent requests are all saved, in order', async () => {
    fake.delayMs = 5;
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        request(app).post('/students').send({ name: `Student ${i}`, group: '1A' }),
      ),
    );
    const saved = JSON.parse(fake.saved as string) as Snapshot;
    expect(saved.students).toHaveLength(8);
    expect(saved.nextStudentId).toBe(9);
    expect(saved.students.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe('when the object store fails', () => {
  it('answers 500 in the standard format and leaves the catalog unchanged', async () => {
    store.reset();
    const fake = new FakePersistence();
    const app = createApp({ persistence: fake });
    await request(app).post('/students').send({ name: 'Ion', group: '1B' });

    fake.failSaves = true;
    const failed = await request(app).post('/students').send({ name: 'Ana', group: '1A' });
    expect(failed.status).toBe(500);
    expect(failed.body.error).toBe('internal');
    expect(failed.body).toHaveProperty('message');

    fake.failSaves = false;
    const students = await request(app).get('/students');
    expect(students.body).toEqual([{ id: 1, name: 'Ion', group: '1B' }]);
    const next = await request(app).post('/students').send({ name: 'Ana', group: '1A' });
    expect(next.body.id).toBe(2);
  });

  it('a failed grade save does not leave the grade or its id behind', async () => {
    store.reset();
    const fake = new FakePersistence();
    const app = createApp({ persistence: fake });
    await request(app).post('/students').send({ name: 'Ion', group: '1B' });

    fake.failSaves = true;
    expect((await request(app).post('/grades').send({ student_id: 1, subject: 'MAP', grade: 9 })).status).toBe(500);
    fake.failSaves = false;
    const retry = await request(app).post('/grades').send({ student_id: 1, subject: 'MAP', grade: 9 });
    expect(retry.status).toBe(201);
    expect(retry.body.id).toBe(1);
  });

  it('a failed reset keeps the data', async () => {
    store.reset();
    const fake = new FakePersistence();
    const app = createApp({ persistence: fake });
    await request(app).post('/students').send({ name: 'Ion', group: '1B' });

    fake.failSaves = true;
    expect((await request(app).post('/reset')).status).toBe(500);
    expect((await request(app).get('/students')).body).toHaveLength(1);
  });
});

describe('parseSnapshot', () => {
  const valid = {
    nextStudentId: 2,
    nextGradeId: 2,
    students: [{ id: 1, name: 'Ion', group: '1B' }],
    grades: [{ id: 1, student_id: 1, subject: 'MAP', grade: 9 }],
  };

  it('accepts a well-formed snapshot', () => {
    expect(parseSnapshot(valid)).toEqual(valid);
  });

  it.each([
    ['not an object', 'text'],
    ['a missing grades list', { ...valid, grades: undefined }],
    ['a bad id counter', { ...valid, nextStudentId: 0 }],
    ['a student without a name', { ...valid, students: [{ id: 1, group: '1B' }] }],
    ['a grade with a text value', { ...valid, grades: [{ id: 1, student_id: 1, subject: 'MAP', grade: '9' }] }],
  ])('rejects %s', (_label, raw) => {
    expect(() => parseSnapshot(raw)).toThrow();
  });
});

describe('S3Persistence', () => {
  /** A stand-in for the S3 client that stores the one object it is given. */
  function stubClient(): { client: S3Client; puts: unknown[] } {
    let body: string | null = null;
    const puts: unknown[] = [];
    const client = {
      async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
        if (command.constructor.name === 'PutObjectCommand') {
          puts.push(command.input);
          body = command.input.Body as string;
          return {};
        }
        if (body === null) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        return { Body: { transformToString: async () => body } };
      },
    } as unknown as S3Client;
    return { client, puts };
  }

  it('returns null while the bucket has no snapshot', async () => {
    const { client } = stubClient();
    expect(await new S3Persistence(client, 'bucket').load()).toBeNull();
  });

  it('writes the snapshot under one key and reads it back unchanged', async () => {
    const { client, puts } = stubClient();
    const persistence = new S3Persistence(client, 'bucket');
    const snapshot: Snapshot = {
      nextStudentId: 2,
      nextGradeId: 3,
      students: [{ id: 1, name: 'Ion', group: '1B' }],
      grades: [
        { id: 1, student_id: 1, subject: 'MAP', grade: 9 },
        { id: 2, student_id: 1, subject: 'POO', grade: 10 },
      ],
    };
    await persistence.save(snapshot);
    expect(puts[0]).toMatchObject({ Bucket: 'bucket', Key: SNAPSHOT_KEY });
    expect(await persistence.load()).toEqual(snapshot);
  });
});

describe('persistenceFromEnv', () => {
  const full = {
    S3_ENDPOINT: 'https://example.invalid',
    S3_BUCKET: 'bucket',
    S3_ACCESS_KEY: 'access',
    S3_SECRET_KEY: 'secret',
  };

  it('is off when no variable is set', () => {
    expect(persistenceFromEnv({})).toBeNull();
  });

  it('is on when all four variables are set', () => {
    expect(persistenceFromEnv(full)).toBeInstanceOf(S3Persistence);
  });

  it('refuses a partial configuration and names what is missing', () => {
    expect(() => persistenceFromEnv({ ...full, S3_SECRET_KEY: undefined })).toThrow(/S3_SECRET_KEY/);
  });
});
