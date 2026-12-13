import { APP_NAME, APP_VERSION, createApp, store } from './app.js';
import { persistenceFromEnv } from './storage.js';

const PORT = 8080;

// With S3_* variables set, the saved catalog is loaded before the first request is served.
const persistence = persistenceFromEnv();
const snapshot = await persistence?.load();
if (snapshot) {
  store.restore(snapshot);
  console.log(
    `restored ${snapshot.students.length} students and ${snapshot.grades.length} grades from the object store`,
  );
}

createApp({ persistence }).listen(PORT, '0.0.0.0', () => {
  console.log(
    `${APP_NAME} ${APP_VERSION} starting on port ${PORT} (${persistence ? 'object store persistence' : 'in-memory only'})`,
  );
});
