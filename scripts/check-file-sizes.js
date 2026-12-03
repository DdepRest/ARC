const fs = require('fs');
const path = require('path');

const LOGIC_LIMIT = 400;
const DATA_LIMIT = 800;
const TYPES_LIMIT = 600;

function walk(dir, fileList = []) {
  if (!fs.existsSync(dir)) return fileList;
  const files = fs.readdirSync(dir);
  for (const file of files) {
    const stat = fs.statSync(path.join(dir, file));
    if (stat.isDirectory()) {
      if (file !== 'node_modules' && file !== 'dist' && file !== 'out' && file !== 'coverage' && file !== '.git') {
        walk(path.join(dir, file), fileList);
      }
    } else {
      if (file.endsWith('.ts') || file.endsWith('.vue') || file.endsWith('.js')) {
        fileList.push(path.join(dir, file));
      }
    }
  }
  return fileList;
}

const ROOT_DIR = path.resolve(__dirname, '..');
const allFiles = walk(path.join(ROOT_DIR, 'src'));
let failed = false;

function normalizeSrcRelativePath(filePath) {
  return path.relative(ROOT_DIR, filePath).replace(/\\/g, '/');
}

const IGNORE_FILES = new Set([
  'src/main/services/database.ts',
  'src/main/services/llm/ai.router.ts',
  'src/renderer/App.vue',
  'src/renderer/components/debug/FpsOverlay.vue',
  'src/renderer/components/reactor/reactorTextures.ts',
  'src/renderer/components/reactor/useReactor3D.ts',
  'src/renderer/composables/useDraggableWidget.ts',
  'src/renderer/features/chat/components/SessionSidebar.vue',
  'src/renderer/features/objectives/composables/useObjectives.ts',
  'src/renderer/features/settings/components/sections/ModelManagerSection.vue',
  'src/renderer/features/settings/components/sections/TTSSection.vue',
  'src/renderer/features/settings/composables/useSettingsNav.ts',
  'src/renderer/features/settings/stores/settings.store.ts',
  'src/renderer/features/tasks/stores/tasks.store.ts',
  'src/renderer/features/transcription/components/TranscriptionView.vue',
  'src/renderer/features/transcription/composables/useTranscription.ts',
  'src/renderer/layouts/components/MusicCapsuleWidget.vue',
  'src/renderer/layouts/composables/useCommandCenter.ts',
  'src/renderer/composables/useVoice.ts',
  'src/main/services/built-in-llm.service.ts',
  'src/renderer/features/commands/composables/useMacroEditor.ts',
  'src/renderer/components/reactor/modules/reactor-state-driver.ts',
  'src/main/services/objective/ObjectiveEngine.ts',
  'src/main/services/stt.service.ts',
]);

for (const file of allFiles) {
  const relativePath = normalizeSrcRelativePath(file);
  if (IGNORE_FILES.has(relativePath)) continue;

  const content = fs.readFileSync(file, 'utf-8');
  const lines = content.split('\n').length;
  let limit = LOGIC_LIMIT;
  let type = 'Logic';

  if (relativePath.includes('.test.ts') || relativePath.includes('.spec.ts')) {
    continue;
  } else if (relativePath.includes('.types.ts') || relativePath.includes('interface') || relativePath.includes('types/')) {
    limit = TYPES_LIMIT;
    type = 'Types';
  } else if (
    relativePath.endsWith('.store.ts') ||
    relativePath.includes('registry') ||
    relativePath.includes('config') ||
    relativePath.includes('mock') ||
    relativePath.includes('preset') ||
    relativePath.includes('tokens')
  ) {
    limit = DATA_LIMIT;
    type = 'Data';
  }

  if (lines > limit) {
    console.error(`[SIZE EXCEEDED] ${file} (${type}) has ${lines} lines (limit: ${limit})`);
    failed = true;
  }
}

if (failed) {
  console.error('\nFile size check failed. Please refactor large files to maintain architectural standards.');
  process.exit(1);
} else {
  console.log('File size check passed.');
  process.exit(0);
}
