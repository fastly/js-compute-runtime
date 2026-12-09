import { fileURLToPath } from 'node:url';
import { dirname, join, isAbsolute } from 'node:path';
import { tooManyEngines, unknownArgument } from './printHelp.js';
import { EnvParser } from './env.js';

export type ParsedInputs =
  | 'help'
  | 'version'
  | {
      disableAOT: boolean;
      aotCache: string;
      enableHttpCache: boolean;
      enableExperimentalHighResolutionTimeMethods: boolean;
      moduleMode: boolean;
      bundle: boolean;
      enableStackTraces: boolean;
      excludeSources: boolean;
      debugIntermediateFilesDir: string | undefined;
      wasmEngine: string;
      wevalBin: string | undefined;
      enableNightmonkey: boolean;
      nightmonkeyBin: string | undefined;
      input: string;
      output: string;
      env: Record<string, string>;
    };

export async function parseInputs(cliInputs: string[]): Promise<ParsedInputs> {
  const __dirname = dirname(fileURLToPath(import.meta.url));

  let enableHttpCache = false;
  let enableExperimentalHighResolutionTimeMethods = false;
  let disableAOT = false;
  let customEngineSet = false;
  let moduleMode = true;
  let bundle = true;
  let wasmEngine = join(__dirname, '../fastly.wasm');
  let aotCache = join(__dirname, '../fastly-ics.wevalcache');
  let customInputSet = false;
  let input = join(process.cwd(), 'bin/index.js');
  let customOutputSet = false;
  let output = join(process.cwd(), 'bin/main.wasm');
  let enableStackTraces = false;
  let excludeSources = false;
  let debugIntermediateFilesDir = undefined;
  let wevalBin = undefined;
  let debugBuild = false;
  let enableNightmonkey = false;
  let nightmonkeyBin: string | undefined = undefined;
  let cliInput;

  const envParser = new EnvParser();

  loop: while ((cliInput = cliInputs.shift())) {
    switch (cliInput) {
      case '--': {
        break loop;
      }
      case '--env': {
        let value = cliInputs.shift();
        if (!value) {
          console.error('Error: --env requires a KEY=VALUE pair');
          process.exit(1);
        }
        // If value ends with comma, it's a continuation
        while (
          value.endsWith(',') &&
          cliInputs.length > 0 &&
          !cliInputs[0].startsWith('-')
        ) {
          value = value + cliInputs.shift();
        }
        envParser.parse(value);
        break;
      }
      case '--enable-experimental-high-resolution-time-methods': {
        enableExperimentalHighResolutionTimeMethods = true;
        break;
      }
      case '--module-mode': {
        moduleMode = true;
        bundle = false;
        break;
      }
      case '--enable-http-cache': {
        enableHttpCache = true;
        break;
      }
      // Opt out of the module-mode default, compiling as a classic script.
      // Named for its most visible effect, but note that it also drops strict
      // mode and `import.meta` — see printHelp.ts.
      case '--disable-top-level-await': {
        moduleMode = false;
        bundle = true;
        break;
      }
      case '--enable-experimental-top-level-await': {
        // moduleMode is now the default, so this flag is a no-op. It is kept
        // so that existing build invocations keep working.
        break;
      }
      case '--disable-aot': {
        disableAOT = true;
        break;
      }
      case '--enable-nightmonkey': {
        enableNightmonkey = true;
        break;
      }
      case '--nightmonkey-bin': {
        const value = cliInputs.shift();
        if (value == null) {
          console.error('Error: --nightmonkey-bin requires a value');
          process.exit(1);
        }
        nightmonkeyBin = isAbsolute(value) ? value : join(process.cwd(), value);
        break;
      }
      case '--enable-aot':
      case '--enable-experimental-aot': {
        console.error(
          'Warning: --enable-aot and --enable-experimental-aot flags are deprecated.\n' +
            'AOT compilation is now enabled by default, and can be disabled by using the --disable - aot flag.',
        );
        break;
      }
      case '-V':
      case '--version': {
        return 'version';
      }
      case '-h':
      case '--help': {
        return 'help';
      }
      case '--starlingmonkey': {
        break;
      }
      case '--debug-build': {
        debugBuild = true;
        console.log('Building with the debug engine');
        break;
      }
      case '--disable-starlingmonkey': {
        console.error(
          'The legacy js-compute-runtime.wasm engine requires an older version of the JS SDK',
        );
        process.exit(1);
      }
      case '--engine-wasm': {
        if (customEngineSet) {
          tooManyEngines();
        }
        const value = cliInputs.shift();
        if (value == null) {
          console.error('Error: --engine-wasm requires a value');
          process.exit(1);
        }
        customEngineSet = true;
        if (isAbsolute(value)) {
          wasmEngine = value;
        } else {
          wasmEngine = join(process.cwd(), value);
        }
        break;
      }
      case '--weval-bin': {
        const value = cliInputs.shift();
        if (value == null) {
          console.error('Error: --weval-bin requires a value');
          process.exit(1);
        }
        if (isAbsolute(value)) {
          wevalBin = value;
        } else {
          wevalBin = join(process.cwd(), value);
        }
        break;
      }
      case '--aot-cache': {
        const value = cliInputs.shift();
        if (value == null) {
          console.error('Error: --aot-cache requires a value');
          process.exit(1);
        }
        if (isAbsolute(value)) {
          aotCache = value;
        } else {
          aotCache = join(process.cwd(), value);
        }
        break;
      }
      case '--enable-stack-traces': {
        enableStackTraces = true;
        break;
      }
      case '--exclude-sources': {
        excludeSources = true;
        break;
      }
      case '--debug-intermediate-files': {
        const value = cliInputs.shift();
        if (value == null) {
          console.error('Error: --debug-intermediate-files requires a value');
          process.exit(1);
        }
        if (isAbsolute(value)) {
          debugIntermediateFilesDir = value;
        } else {
          debugIntermediateFilesDir = join(process.cwd(), value);
        }
        break;
      }
      default: {
        if (cliInput.startsWith('--engine-wasm=')) {
          if (customEngineSet) {
            tooManyEngines();
          }
          const value = cliInput.replace(/--engine-wasm=+/, '');
          customEngineSet = true;
          if (isAbsolute(value)) {
            wasmEngine = value;
          } else {
            wasmEngine = join(process.cwd(), value);
          }
          break;
        } else if (cliInput.startsWith('--env=')) {
          const value = cliInput.replace(/--env=/, '');
          envParser.parse(value);
          break;
        } else if (cliInput.startsWith('--weval-bin=')) {
          const value = cliInput.replace(/--weval-bin=/, '');
          if (isAbsolute(value)) {
            wevalBin = value;
          } else {
            wevalBin = join(process.cwd(), value);
          }
          break;
        } else if (cliInput.startsWith('--nightmonkey-bin=')) {
          const value = cliInput.replace(/--nightmonkey-bin=/, '');
          nightmonkeyBin = isAbsolute(value)
            ? value
            : join(process.cwd(), value);
          break;
        } else if (cliInput.startsWith('--aot-cache=')) {
          const value = cliInput.replace(/--aot-cache=/, '');
          if (isAbsolute(value)) {
            aotCache = value;
          } else {
            aotCache = join(process.cwd(), value);
          }
          break;
        } else if (cliInput.startsWith('--debug-intermediate-files=')) {
          const value = cliInput.replace(/--debug-intermediate-files=/, '');
          if (isAbsolute(value)) {
            debugIntermediateFilesDir = value;
          } else {
            debugIntermediateFilesDir = join(process.cwd(), value);
          }
          break;
        } else if (cliInput.startsWith('-')) {
          unknownArgument(cliInput);
        } else {
          if (!customInputSet) {
            customInputSet = true;
            if (isAbsolute(cliInput)) {
              input = cliInput;
            } else {
              input = join(process.cwd(), cliInput);
            }
          } else if (!customOutputSet) {
            customOutputSet = true;
            if (isAbsolute(cliInput)) {
              output = cliInput;
            } else {
              output = join(process.cwd(), cliInput);
            }
          } else {
            unknownArgument(cliInput);
          }
        }
      }
    }
  }

  if (enableNightmonkey && disableAOT) {
    console.error(
      'Error: --enable-nightmonkey cannot be combined with --disable-aot',
    );
    process.exit(1);
  }

  if (!customEngineSet) {
    if (enableNightmonkey) {
      // NightMonkey bakes in release-mode SpiderMonkey struct offsets, so
      // there's no `fastly-nightmonkey.debug.wasm`. When --debug-build is
      // combined with --enable-nightmonkey, fall back to the non-AOT
      // debug engine so `--debug-build` still buys engine-level stack
      // traces; the user can drop --enable-nightmonkey if they want to
      // keep NightMonkey.
      if (debugBuild) {
        console.error(
          'Warning: --debug-build is not supported with --enable-nightmonkey (NightMonkey requires a release-mode SpiderMonkey). Falling back to fastly.debug.wasm without NightMonkey.',
        );
        wasmEngine = join(__dirname, '../fastly.debug.wasm');
        enableNightmonkey = false;
      } else {
        wasmEngine = join(__dirname, '../fastly-nightmonkey.wasm');
      }
    } else if (!disableAOT) {
      // No debug variant of the weval engine is built; fall back to the
      // non-weval debug engine, which still runs via wizer.
      wasmEngine = join(
        __dirname,
        debugBuild ? '../fastly.debug.wasm' : '../fastly-weval.wasm',
      );
    } else if (debugBuild) {
      wasmEngine = join(__dirname, '../fastly.debug.wasm');
    }
  }

  if (wevalBin && disableAOT) {
    console.error(
      'Warning: --weval-bin has no effect with --disable-aot, as weval is only used for AOT compilation',
    );
  }

  if (wevalBin && enableNightmonkey) {
    console.error(
      'Warning: --weval-bin has no effect with --enable-nightmonkey, which uses NightMonkey instead of weval',
    );
  }

  if (nightmonkeyBin && !enableNightmonkey) {
    console.error(
      'Warning: --nightmonkey-bin has no effect without --enable-nightmonkey',
    );
  }

  return {
    enableExperimentalHighResolutionTimeMethods,
    enableHttpCache,
    moduleMode,
    bundle,
    disableAOT,
    aotCache,
    enableStackTraces,
    excludeSources,
    debugIntermediateFilesDir,
    input,
    output,
    wasmEngine,
    wevalBin,
    enableNightmonkey,
    nightmonkeyBin,
    env: envParser.getEnv(),
  };
}
