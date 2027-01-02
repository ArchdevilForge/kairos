import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_TIMEOUT_MS = 15_000;
const REQUIRED_HELP_FLAGS = ['-config', '-desk-listen'];

export function parseArgs(argv) {
  const opts = {
    resourcesDir: '',
    binName: process.platform === 'win32' ? 'kairosd.exe' : 'kairosd',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--resources-dir' && i + 1 < argv.length) {
      opts.resourcesDir = argv[i + 1];
      i += 1;
    } else if (arg === '--bin-name' && i + 1 < argv.length) {
      opts.binName = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  if (!opts.resourcesDir) {
    throw new Error('Missing required argument: --resources-dir <path>');
  }
  return opts;
}

export function verifyPackagedResources({
  resourcesDir,
  binName = process.platform === 'win32' ? 'kairosd.exe' : 'kairosd',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  platform = process.platform,
}) {
  const resolvedResources = path.resolve(resourcesDir);
  if (!fs.existsSync(resolvedResources) || !fs.statSync(resolvedResources).isDirectory()) {
    throw new Error(`Packaged resources directory not found: ${resolvedResources}`);
  }

  const binPath = path.join(resolvedResources, binName);
  if (!fs.existsSync(binPath) || !fs.statSync(binPath).isFile()) {
    throw new Error(`Bundled kairosd binary not found: ${binPath}`);
  }
  if (platform !== 'win32') {
    try {
      fs.accessSync(binPath, fs.constants.X_OK);
    } catch {
      throw new Error(`Bundled kairosd binary is not executable: ${binPath}`);
    }
  }

  const configExamplePath = path.join(resolvedResources, 'config', 'config.yaml.example');
  if (!fs.existsSync(configExamplePath) || !fs.statSync(configExamplePath).isFile()) {
    throw new Error(`Bundled config example not found: ${configExamplePath}`);
  }
  const configStat = fs.statSync(configExamplePath);
  if (configStat.size === 0) {
    throw new Error(`Bundled config example is empty: ${configExamplePath}`);
  }

  const proc = spawnSync(binPath, ['-h'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });

  if (proc.error) {
    throw new Error(`Failed to execute ${binPath} -h: ${proc.error.message}`);
  }
  if (proc.status !== 0) {
    const details = (proc.stderr || proc.stdout || '').trim();
    throw new Error(
      `Expected ${binPath} -h to exit 0, got status=${proc.status}${proc.signal ? ` signal=${proc.signal}` : ''}${details ? `: ${details}` : ''}`,
    );
  }

  const combinedOutput = `${proc.stdout || ''}\n${proc.stderr || ''}`;
  for (const flag of REQUIRED_HELP_FLAGS) {
    if (!combinedOutput.includes(flag)) {
      throw new Error(`Output of ${binPath} -h did not include expected flag '${flag}'`);
    }
  }

  return {
    resourcesDir: resolvedResources,
    binPath,
    configExamplePath,
    configBytes: configStat.size,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const result = verifyPackagedResources(opts);
  console.log(
    `[smoke-package] OK: ${result.binPath} (-h exit 0) and ${result.configExamplePath} (${result.configBytes} bytes)`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    console.error(`[smoke-package] FAIL: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
