import { app } from 'electron';
import { join } from 'node:path';

process.env.WELEARN_STUDIO_DATA_DIR ||= join(process.env.LOCALAPPDATA || app.getPath('appData'), 'WeLearn Studio', 'Data');

await import('./src/main/index.mjs');
