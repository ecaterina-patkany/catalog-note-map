// Optional persistence of the catalog in an S3-compatible object store (Cloudflare R2).
// The whole catalog is one JSON object; the app loads it at startup and rewrites it after
// every change. When the S3_* variables are not set, nothing here is used.

import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

import type { Grade, Student } from './app.js';

export const SNAPSHOT_KEY = 'catalog.json';

/** Everything the application needs to continue after a restart, including the id counters. */
export interface Snapshot {
  nextStudentId: number;
  nextGradeId: number;
  students: Student[];
  grades: Grade[];
}

export interface Persistence {
  /** The saved snapshot, or null when nothing has been saved yet. */
  load(): Promise<Snapshot | null>;
  save(snapshot: Snapshot): Promise<void>;
}

/** Thrown when a change could not be written to the object store. */
export class PersistenceError extends Error {
  constructor(cause: unknown) {
    super('could not save data to the object store', { cause });
    this.name = 'PersistenceError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/**
 * Checks the shape of data read from the bucket. A corrupt object must stop the startup:
 * carrying on with an empty catalog would overwrite the saved data on the next change.
 */
export function parseSnapshot(raw: unknown): Snapshot {
  if (!isRecord(raw) || !Array.isArray(raw.students) || !Array.isArray(raw.grades)) {
    throw new Error(`${SNAPSHOT_KEY} is not a valid catalog snapshot`);
  }
  if (!isPositiveInteger(raw.nextStudentId) || !isPositiveInteger(raw.nextGradeId)) {
    throw new Error(`${SNAPSHOT_KEY} has invalid id counters`);
  }
  const students = raw.students.map((entry: unknown): Student => {
    if (
      !isRecord(entry) ||
      !isPositiveInteger(entry.id) ||
      typeof entry.name !== 'string' ||
      typeof entry.group !== 'string'
    ) {
      throw new Error(`${SNAPSHOT_KEY} contains an invalid student`);
    }
    return { id: entry.id, name: entry.name, group: entry.group };
  });
  const grades = raw.grades.map((entry: unknown): Grade => {
    if (
      !isRecord(entry) ||
      !isPositiveInteger(entry.id) ||
      !isPositiveInteger(entry.student_id) ||
      typeof entry.subject !== 'string' ||
      typeof entry.grade !== 'number'
    ) {
      throw new Error(`${SNAPSHOT_KEY} contains an invalid grade`);
    }
    return {
      id: entry.id,
      student_id: entry.student_id,
      subject: entry.subject,
      grade: entry.grade,
    };
  });
  return { nextStudentId: raw.nextStudentId, nextGradeId: raw.nextGradeId, students, grades };
}

function isMissingObject(err: unknown): boolean {
  const error = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404;
}

export class S3Persistence implements Persistence {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  async load(): Promise<Snapshot | null> {
    let text: string;
    try {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: SNAPSHOT_KEY }),
      );
      text = (await response.Body?.transformToString('utf-8')) ?? '';
    } catch (err) {
      if (isMissingObject(err)) return null;
      throw err;
    }
    return parseSnapshot(JSON.parse(text));
  }

  async save(snapshot: Snapshot): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: SNAPSHOT_KEY,
        Body: JSON.stringify(snapshot),
        ContentType: 'application/json',
      }),
    );
  }
}

/**
 * Builds the S3 persistence from S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY and S3_SECRET_KEY.
 * Returns null when none of them is set (in-memory mode). A partial configuration is an
 * error, so a typo in one variable name cannot silently turn persistence off.
 */
export function persistenceFromEnv(
  environment: NodeJS.ProcessEnv = process.env,
): Persistence | null {
  const names = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'] as const;
  const missing = names.filter((name) => !environment[name]);
  if (missing.length === names.length) return null;
  if (missing.length > 0) {
    throw new Error(`incomplete object store configuration, missing: ${missing.join(', ')}`);
  }

  const client = new S3Client({
    endpoint: environment.S3_ENDPOINT,
    region: 'auto', // R2 ignores the region; other S3-compatible services accept any value
    forcePathStyle: true, // bucket in the path, not in the host name: works with any endpoint
    credentials: {
      accessKeyId: environment.S3_ACCESS_KEY as string,
      secretAccessKey: environment.S3_SECRET_KEY as string,
    },
    // Do not add checksum headers that some S3-compatible services do not understand.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return new S3Persistence(client, environment.S3_BUCKET as string);
}
