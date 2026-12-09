import { dirname, join, sep, normalize } from 'node:path';
import { tmpdir, freemem } from 'node:os';
import {
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
} from 'node:child_process';
import { mkdir, readFile, mkdtemp } from 'node:fs/promises';
import { existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { isDirectory, isFile } from './files.js';
import { getWevalPath } from './getWevalPath.js';
import { CompilerContext } from './compilerPipeline.js';
import { bundleStep } from './compiler-steps/bundle.js';
import { precompileRegexesStep } from './compiler-steps/precompileRegexes.js';
import { addStackMappingHelpersStep } from './compiler-steps/addStackMappingHelpers.js';
import { addFastlyHelpersStep } from './compiler-steps/addFastlyHelpers.js';
import { composeSourcemapsStep } from './compiler-steps/composeSourcemaps.js';

const maybeWindowsPath =
  process.platform === 'win32'
    ? (path: string) => {
        return '//?/' + path.replace(/\\/g, '/');
      }
    : (path: string) => path;

async function getTmpDir() {
  return await mkdtemp(normalize(tmpdir() + sep));
}

async function wasmtime(): Promise<string> {
  const binary = process.platform === 'win32' ? 'wasmtime.exe' : 'wasmtime';
  return fileURLToPath(
    new URL(`../vendor/wasmtime/bin/${binary}`, import.meta.url),
  );
}

export type CompileApplicationToWasmParams = {
  input: string;
  output: string;
  wasmEngine: string;
  enableHttpCache: boolean;
  enableExperimentalHighResolutionTimeMethods: boolean;
  disableAOT: boolean;
  aotCache: string;
  enableStackTraces: boolean;
  excludeSources: boolean;
  debugIntermediateFilesDir: string | undefined;
  wevalBin: string | undefined;
  enableNightmonkey: boolean;
  nightmonkeyBin: string | undefined;
  moduleMode: boolean;
  doBundle: boolean;
  env: Record<string, string>;
};

export async function compileApplicationToWasm(
  params: CompileApplicationToWasmParams,
) {
  const {
    output,
    wasmEngine,
    enableHttpCache = false,
    enableExperimentalHighResolutionTimeMethods = false,
    disableAOT = false,
    aotCache = '',
    enableStackTraces,
    excludeSources,
    debugIntermediateFilesDir,
    wevalBin,
    enableNightmonkey = false,
    nightmonkeyBin,
    moduleMode = false,
    doBundle = false,
    env,
  } = params;

  let input = params.input;

  try {
    if (!(await isFile(input))) {
      console.error(
        `Error: The \`input\` path does not point to a file: ${input}`,
      );
      process.exit(1);
    }
  } catch {
    console.error(
      `Error: The \`input\` path points to a non-existent file: ${input}`,
    );
    process.exit(1);
  }

  try {
    await readFile(input, { encoding: 'utf-8' });
  } catch (maybeError: unknown) {
    const error =
      maybeError instanceof Error ? maybeError : new Error(String(maybeError));
    console.error(
      `Error: Failed to open the \`input\` (${input})`,
      error.message,
    );
    process.exit(1);
  }

  try {
    if (!(await isFile(wasmEngine))) {
      console.error(
        `Error: The \`wasmEngine\` path does not point to a file: ${wasmEngine}`,
      );
      process.exit(1);
    }
  } catch {
    console.error(
      `Error: The \`wasmEngine\` path points to a non-existent file: ${wasmEngine}`,
    );
    process.exit(1);
  }

  // If output exists already, make sure it's not a directory
  // (we'll try to overwrite it if it's a file)
  try {
    if (await isDirectory(output)) {
      console.error(
        `Error: The \`output\` path points to a directory: ${output}`,
      );
      process.exit(1);
    }
  } catch {
    // Output doesn't exist
  }

  try {
    await mkdir(dirname(output), {
      recursive: true,
    });
  } catch (maybeError: unknown) {
    const error =
      maybeError instanceof Error ? maybeError : new Error(String(maybeError));
    console.error(
      `Error: Failed to create the \`output\` (${dirname(output)}) directory: ${output}`,
      error.message,
    );
    process.exit(1);
  }

  if (debugIntermediateFilesDir != null) {
    try {
      console.log(
        `Preparing \`debug-intermediate-files\` directory: ${debugIntermediateFilesDir}`,
      );
      await mkdir(debugIntermediateFilesDir, {
        recursive: true,
      });
    } catch (maybeError: unknown) {
      const error =
        maybeError instanceof Error
          ? maybeError
          : new Error(String(maybeError));
      console.error(
        `Error: Failed to create the \`debug-intermediate-files\` (${debugIntermediateFilesDir}) directory`,
        error.message,
      );
      process.exit(1);
    }
  }

  const tmpDir = await getTmpDir();

  try {
    if (doBundle) {
      const ctx = new CompilerContext(
        input,
        tmpDir,
        debugIntermediateFilesDir,
        moduleMode,
        enableStackTraces,
        excludeSources,
      );

      // bundle input -> apply esbuild (bundle package imports, apply Fastly Plugin)
      ctx.addCompilerPipelineStep(bundleStep);

      // precompile regexes
      ctx.addCompilerPipelineStep(precompileRegexesStep);

      // add stack mapping helpers
      if (enableStackTraces) {
        ctx.addCompilerPipelineStep(addStackMappingHelpersStep);
      }

      // add Fastly helpers
      ctx.addCompilerPipelineStep(addFastlyHelpersStep);

      // compile sourcemaps up to this point and inject into bundle
      if (enableStackTraces) {
        ctx.addCompilerPipelineStep(composeSourcemapsStep);
      }

      await ctx.applyCompilerPipeline();
      await ctx.maybeWriteDebugIntermediateFile('fastly_bundle.js');

      // the output of the pipeline is the Wizer/Weval input
      input = ctx.outFilepath;
    }

    const spawnOpts = {
      stdio: [null, process.stdout, process.stderr],
      input: maybeWindowsPath(input),
      encoding: 'utf-8',
      env: {
        ...env,
        ENABLE_EXPERIMENTAL_HIGH_RESOLUTION_TIME_METHODS:
          enableExperimentalHighResolutionTimeMethods ? '1' : '0',
        ENABLE_EXPERIMENTAL_HTTP_CACHE: enableHttpCache ? '1' : '0',
        RUST_MIN_STACK: String(
          Math.max(8 * 1024 * 1024, Math.floor(freemem() * 0.1)),
        ),
      },
    } satisfies SpawnSyncOptionsWithStringEncoding;

    const resolveNightmonkeyBin = () => {
      if (nightmonkeyBin) return nightmonkeyBin;

      // Prefer the installed per-platform optional dependency, which is what
      // production installs get. The package name is tied to node's own
      // platform/arch strings, matching how npm's own `os` + `cpu` fields
      // are evaluated.
      const pkg = `@fastly/js-compute-nightmonkey-${process.platform}-${process.arch}`;
      const binFile =
        process.platform === 'win32' ? 'nightmonkey.exe' : 'nightmonkey';
      const require = createRequire(import.meta.url);
      try {
        return require.resolve(`${pkg}/bin/${binFile}`);
      } catch {
        // Not installed. Fall through to the local dev path.
      }

      // Local development: `runtime/fastly/build-release-nightmonkey.sh` drops
      // the binary at the repo root as `fastly-nightmonkey[.exe]`, matching
      // the fastly-* naming of the other engine artifacts there.
      const devName =
        process.platform === 'win32'
          ? 'fastly-nightmonkey.exe'
          : 'fastly-nightmonkey';
      const devPath = fileURLToPath(new URL(`../${devName}`, import.meta.url));
      if (existsSync(devPath)) return devPath;

      throw new Error(
        `NightMonkey compiler not found. Expected the ${pkg} package to be installed (it ships as an optionalDependency of @fastly/js-compute), or ${devPath} to exist for local builds, or --nightmonkey-bin to point at a compatible binary. If you are on a platform without a published NightMonkey compiler (currently: linux x64/arm64, darwin arm64, win32 x64), build one from a matching StarlingMonkey tree and pass it via --nightmonkey-bin.`,
      );
    };

    const runNightMonkey = (snapshotPath: string) => {
      const bin = resolveNightmonkeyBin();
      const extraFlags = (process.env.NIGHTMONKEY_FLAGS ?? '')
        .split(/\s+/)
        .filter(Boolean);
      const nmProcess = spawnSync(
        bin,
        [
          ...(enableStackTraces ? ['--keep-names'] : []),
          ...extraFlags,
          snapshotPath,
          '-o',
          output,
        ],
        {
          stdio: [null, process.stdout, process.stderr],
          encoding: 'utf-8',
          env,
        },
      );
      if (nmProcess.status !== 0) {
        throw new Error(`NightMonkey compilation failure`);
      }
      process.exitCode = nmProcess.status;
    };

    const wizerArgs = (preopenDirs: string[], outputPath: string) => [
      'wizer',
      '-S',
      'cli',
      '-S',
      'inherit-env',
      '-W',
      'bulk-memory',
      '-W',
      'unknown-imports-trap',
      ...preopenDirs.flatMap((d) => [`--dir=${d}`]),
      '-r',
      '_start=wizer.resume',
      '-o',
      outputPath,
      wasmEngine,
    ];

    const wevalArgs = (preopenDirs: string[], outputPath: string) => [
      'weval',
      '-v',
      ...(aotCache ? ['--cache-ro', aotCache] : []),
      ...preopenDirs.flatMap((d) => ['--dir', d]),
      '-w',
      '-i',
      wasmEngine,
      '-o',
      outputPath,
    ];

    try {
      if (!doBundle) {
        const preopens = [maybeWindowsPath(process.cwd())];
        if (enableNightmonkey) {
          const wasmtimePath = await wasmtime();
          const snapshot = join(tmpDir, 'nightmonkey-snapshot.wasm');
          const wizerProcess = spawnSync(
            wasmtimePath,
            wizerArgs(preopens, snapshot),
            spawnOpts,
          );
          if (wizerProcess.status !== 0) {
            throw new Error(`Wizer initialization failure`);
          }
          runNightMonkey(snapshot);
        } else if (!disableAOT) {
          const wevalPath = wevalBin ?? (await getWevalPath());
          const wevalProcess = spawnSync(
            wevalPath,
            wevalArgs(preopens, output),
            spawnOpts,
          );
          if (wevalProcess.status !== 0) {
            throw new Error(`Weval initialization failure`);
          }
          process.exitCode = wevalProcess.status;
        } else {
          const wasmtimePath = await wasmtime();
          const wizerProcess = spawnSync(
            wasmtimePath,
            wizerArgs(preopens, output),
            spawnOpts,
          );
          if (wizerProcess.status !== 0) {
            throw new Error(`Wizer initialization failure`);
          }
          process.exitCode = wizerProcess.status;
        }
      } else {
        spawnOpts.input = `${maybeWindowsPath(input)}${moduleMode ? '' : ' --legacy-script'}`;
        const preopens = ['.', maybeWindowsPath(dirname(input))];
        if (enableNightmonkey) {
          const wasmtimePath = await wasmtime();
          const snapshot = join(tmpDir, 'nightmonkey-snapshot.wasm');
          const wizerProcess = spawnSync(
            wasmtimePath,
            wizerArgs(preopens, snapshot),
            spawnOpts,
          );
          if (wizerProcess.status !== 0) {
            throw new Error(`Wizer initialization failure`);
          }
          runNightMonkey(snapshot);
        } else if (!disableAOT) {
          const wevalPath = wevalBin ?? (await getWevalPath());
          const wevalProcess = spawnSync(
            wevalPath,
            wevalArgs(preopens, output),
            spawnOpts,
          );
          if (wevalProcess.status !== 0) {
            throw new Error(`Weval initialization failure`);
          }
          process.exitCode = wevalProcess.status;
        } else {
          const wasmtimePath = await wasmtime();
          const wizerProcess = spawnSync(
            wasmtimePath,
            wizerArgs(preopens, output),
            spawnOpts,
          );
          if (wizerProcess.status !== 0) {
            throw new Error(`Wizer initialization failure`);
          }
          process.exitCode = wizerProcess.status;
        }
      }
    } catch (maybeError: unknown) {
      const error =
        maybeError instanceof Error
          ? maybeError
          : new Error(String(maybeError));
      throw new Error(
        `Error: Failed to compile JavaScript to Wasm:\n${error.message}`,
      );
    }
  } finally {
    rmSync(tmpDir, { recursive: true });
  }
}
