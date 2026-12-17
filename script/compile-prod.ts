import { spawnSync } from 'child_process'
import * as path from 'path'

const configs = ['main', 'renderer', 'crash', 'cli', 'highlighter'] as const
const root = path.dirname(__dirname)
const webpackCli = require.resolve('webpack-cli/bin/cli.js')
const maxOldSpaceSize = process.env.DESKTOP_MAX_OLD_SPACE_SIZE ?? '4096'

const existingNodeOptions = process.env.NODE_OPTIONS ?? ''
const nodeOptions =
  existingNodeOptions.includes('--max_old_space_size') ||
  existingNodeOptions.includes('--max-old-space-size')
    ? existingNodeOptions
    : `${existingNodeOptions} --max_old_space_size=${maxOldSpaceSize}`.trim()

for (const name of configs) {
  console.log(`\nCompiling production bundle: ${name}…`)
  const result = spawnSync(
    process.execPath,
    [
      webpackCli,
      '--config',
      'app/webpack.production.ts',
      '--config-name',
      name,
    ],
    {
      cwd: root,
      stdio: 'inherit',
      env: {
        ...process.env,
        NODE_ENV: 'production',
        TS_NODE_PROJECT: 'script/tsconfig.json',
        NODE_OPTIONS: nodeOptions,
      },
    }
  )

  if (result.status !== 0) {
    process.exit(result.status || 1)
  }
}
