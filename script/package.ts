/* eslint-disable no-sync */

import * as cp from 'child_process'
import * as os from 'os'
import * as path from 'path'
import * as electronInstaller from 'electron-winstaller'
import { getProductName, getCompanyName } from '../app/package-info'
import {
  getDistPath,
  getOSXZipPath,
  getWindowsIdentifierName,
  getWindowsStandaloneName,
  getWindowsInstallerName,
  shouldMakeDelta,
  getUpdatesURL,
  isPublishable,
  getBundleSizes,
  getDistRoot,
  getDistArchitecture,
  getIconDirectory,
} from './dist-info'
import { isGitHubActions } from './build-platforms'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { getVersion } from '../app/package-info'
import { computeBundleHashSync } from '../app/src/lib/compute-bundle-hash'
import { rename } from 'fs/promises'
import { join } from 'path'
import { assertNonNullable } from '../app/src/lib/fatal-error'

const distPath = getDistPath()
const productName = getProductName()
const outputDir = getDistRoot()

const assertExistsSync = (path: string) => {
  if (!existsSync(path)) {
    throw new Error(`Expected ${path} to exist`)
  }
}

if (process.platform === 'darwin') {
  packageOSX()
} else if (process.platform === 'win32') {
  packageWindows()
} else if (process.platform === 'linux') {
  packageLinux()
} else {
  console.error(`I don't know how to package for ${process.platform} :(`)
  process.exit(1)
}

console.log('Writing bundle size info…')
writeFileSync(
  path.join(getDistRoot(), 'bundle-size.json'),
  JSON.stringify(getBundleSizes())
)

console.log('Writing bundle hash…')
writeFileSync(
  path.join(getDistRoot(), 'bundle-hash.json'),
  JSON.stringify({
    bundleHash: computeBundleHashSync(path.join(__dirname, '..', 'out')),
  })
)

function packageOSX() {
  const dest = getOSXZipPath()
  rmSync(dest, { recursive: true, force: true })

  console.log('Packaging for macOS…')
  cp.execSync(
    `ditto -ck --keepParent "${distPath}/${productName}.app" "${dest}"`
  )
}

function packageWindows() {
  const iconSource = join(getIconDirectory(), 'icon-logo.ico')

  if (!existsSync(iconSource)) {
    console.error(`expected setup icon not found at location: ${iconSource}`)
    process.exit(1)
  }

  const splashScreenPath = path.resolve(
    __dirname,
    '../app/static/logos/win32-installer-splash.gif'
  )

  if (!existsSync(splashScreenPath)) {
    console.error(
      `expected setup splash screen gif not found at location: ${splashScreenPath}`
    )
    process.exit(1)
  }

  const iconUrl = 'https://desktop.githubusercontent.com/app-icon.ico'

  const nugetPkgName = getWindowsIdentifierName()
  const options: electronInstaller.Options = {
    name: nugetPkgName,
    appDirectory: distPath,
    outputDirectory: outputDir,
    authors: getCompanyName(),
    iconUrl: iconUrl,
    setupIcon: iconSource,
    loadingGif: splashScreenPath,
    exe: `${nugetPkgName}.exe`,
    title: productName,
    setupExe: getWindowsStandaloneName(),
    setupMsi: getWindowsInstallerName(),
  }

  if (shouldMakeDelta()) {
    const url = new URL(getUpdatesURL())
    // Make sure Squirrel.Windows isn't affected by partially or completely
    // disabled releases.
    url.searchParams.set('bypassStaggeredRelease', '1')
    options.remoteReleases = url.toString()
  }

  if (isGitHubActions() && isPublishable()) {
    assertNonNullable(process.env.RUNNER_TEMP, 'Missing RUNNER_TEMP env var')

    const acsPath = join(process.env.RUNNER_TEMP, 'acs')
    const dlibPath = join(acsPath, 'bin', 'x64', 'Azure.CodeSigning.Dlib.dll')

    assertExistsSync(dlibPath)

    const metadataPath = join(acsPath, 'metadata.json')
    const acsMetadata = {
      Endpoint: 'https://wus3.codesigning.azure.net/',
      CodeSigningAccountName: 'GitHubInc',
      CertificateProfileName: 'GitHubInc',
      CorrelationId: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
    }
    writeFileSync(metadataPath, JSON.stringify(acsMetadata))

    options.signWithParams = `/v /fd SHA256 /tr "http://timestamp.acs.microsoft.com" /td SHA256 /dlib "${dlibPath}" /dmdf "${metadataPath}"`
  }

  console.log('Packaging for Windows…')
  electronInstaller
    .createWindowsInstaller(options)
    .then(() => console.log(`Installers created in ${outputDir}`))
    .then(async () => {
      // electron-winstaller (more specifically Squirrel.Windows) doesn't let
      // us control the name of the nuget packages but we want them to include
      // the architecture similar to how the setup exe and msi do so we'll just
      // have to rename them here after the fact.
      const arch = getDistArchitecture()
      const prefix = `${getWindowsIdentifierName()}-${getVersion()}`

      for (const kind of shouldMakeDelta() ? ['full', 'delta'] : ['full']) {
        const from = join(outputDir, `${prefix}-${kind}.nupkg`)
        const to = join(outputDir, `${prefix}-${arch}-${kind}.nupkg`)

        console.log(`Renaming ${from} to ${to}`)
        await rename(from, to)
      }
    })
    .catch(e => {
      console.error(`Error packaging: ${e}`)
      process.exit(1)
    })
}

function commandExists(command: string): boolean {
  const result = cp.spawnSync('which', [command], { stdio: 'ignore' })
  return result.status === 0
}

function getLinuxDesktopEntry(): string {
  return [
    '[Desktop Entry]',
    `Name=${productName}`,
    'Comment=Simple collaboration from your desktop',
    'GenericName=Git Client',
    'Exec=/usr/bin/github-desktop %U',
    'Icon=github-desktop',
    'Type=Application',
    'StartupNotify=true',
    'Categories=GNOME;GTK;Development;RevisionControl;',
    'MimeType=x-scheme-handler/x-github-desktop-auth;x-scheme-handler/x-github-client;',
    '',
  ].join('\n')
}

function stageLinuxFiles(targetRoot: string, iconSource: string): void {
  const optDir = join(targetRoot, 'opt', 'github-desktop')
  const binDir = join(targetRoot, 'usr', 'bin')
  const appsDir = join(targetRoot, 'usr', 'share', 'applications')
  const iconsDir = join(
    targetRoot,
    'usr',
    'share',
    'icons',
    'hicolor',
    '512x512',
    'apps'
  )

  mkdirSync(optDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  mkdirSync(appsDir, { recursive: true })
  mkdirSync(iconsDir, { recursive: true })

  cpSync(distPath, optDir, { recursive: true })
  chmodSync(join(optDir, 'desktop'), 0o755)
  const sandboxPath = join(optDir, 'chrome-sandbox')
  if (existsSync(sandboxPath)) {
    chmodSync(sandboxPath, 0o4755)
  }

  symlinkSync('/opt/github-desktop/desktop', join(binDir, 'github-desktop'))
  writeFileSync(join(appsDir, 'github-desktop.desktop'), getLinuxDesktopEntry())
  cpSync(iconSource, join(iconsDir, 'github-desktop.png'))
}

function packageLinux() {
  assertExistsSync(distPath)
  const iconSource = path.resolve(
    __dirname,
    '../app/static/linux/icon-logo.png'
  )
  assertExistsSync(iconSource)

  const arch = getDistArchitecture()
  const version = getVersion()
  const hasDpkgDeb = commandExists('dpkg-deb')
  const hasRpmBuild = commandExists('rpmbuild')

  if (!hasDpkgDeb && !hasRpmBuild) {
    console.error(
      'Neither dpkg-deb nor rpmbuild was found on PATH. Install dpkg and/or rpm-build to package for Linux.'
    )
    process.exit(1)
  }

  const workDir = join(os.tmpdir(), `github-desktop-linux-pkg-${process.pid}`)
  rmSync(workDir, { recursive: true, force: true })
  mkdirSync(workDir, { recursive: true })

  try {
    if (hasDpkgDeb) {
      packageDebian(workDir, arch, version, iconSource)
    } else {
      console.warn('dpkg-deb not found; skipping .deb packaging.')
    }

    if (hasRpmBuild) {
      packageRPM(workDir, arch, version, iconSource)
    } else {
      console.warn('rpmbuild not found; skipping .rpm packaging.')
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

function packageDebian(
  workDir: string,
  arch: 'arm64' | 'x64',
  version: string,
  iconSource: string
) {
  console.log('Packaging .deb for Debian/Ubuntu…')
  const debArch = arch === 'arm64' ? 'arm64' : 'amd64'
  const debVersion = version.replace(/-/g, '~')
  const stagingDir = join(workDir, `deb-${arch}`)
  const debianDir = join(stagingDir, 'DEBIAN')

  mkdirSync(debianDir, { recursive: true })
  chmodSync(debianDir, 0o755)
  stageLinuxFiles(stagingDir, iconSource)

  const control = [
    'Package: github-desktop',
    `Version: ${debVersion}`,
    'Section: devel',
    'Priority: optional',
    `Architecture: ${debArch}`,
    `Maintainer: ${getCompanyName()} <opensource+desktop@github.com>`,
    'Depends: libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1, libsecret-1-0',
    'Description: Simple collaboration from your desktop',
    ' GitHub Desktop is an open source Electron-based GitHub app.',
    '',
  ].join('\n')

  writeFileSync(join(debianDir, 'control'), control)
  chmodSync(join(debianDir, 'control'), 0o644)

  const outputDeb = join(outputDir, `GitHubDesktop-linux-${arch}.deb`)
  rmSync(outputDeb, { force: true })

  cp.execFileSync(
    'dpkg-deb',
    ['-Zgzip', '--build', '--root-owner-group', stagingDir, outputDeb],
    { stdio: 'inherit' }
  )
  console.log(`Created ${outputDeb}`)
}

function packageRPM(
  workDir: string,
  arch: 'arm64' | 'x64',
  version: string,
  iconSource: string
) {
  console.log('Packaging .rpm for Fedora/RHEL…')
  const rpmArch = arch === 'arm64' ? 'aarch64' : 'x86_64'
  const [baseVersion, preRelease] = version.split('-', 2)
  const rpmRelease = preRelease
    ? `0.${preRelease.replace(/[^A-Za-z0-9.]/g, '.')}`
    : '1'

  const topDir = join(workDir, `rpm-${arch}`)
  const stagingRoot = join(topDir, 'STAGING')
  const tmpDir = join(topDir, 'TMP')
  for (const dir of ['BUILD', 'RPMS', 'SOURCES', 'SPECS', 'SRPMS', 'TMP']) {
    mkdirSync(join(topDir, dir), { recursive: true })
  }

  stageLinuxFiles(stagingRoot, iconSource)

  const specPath = join(topDir, 'SPECS', 'github-desktop.spec')
  const spec = [
    '%global __strip /bin/true',
    '%global debug_package %{nil}',
    '%define _build_id_links none',
    '%define _binary_payload w6.gzdio',
    '',
    'Name:           github-desktop',
    `Version:        ${baseVersion}`,
    `Release:        ${rpmRelease}`,
    'Summary:        Simple collaboration from your desktop',
    'License:        MIT',
    'URL:            https://desktop.github.com/',
    'AutoReqProv:    no',
    'Requires:       gtk3, libnotify, nss, libXScrnSaver, libXtst, xdg-utils, at-spi2-core, libuuid, libsecret',
    '',
    '%description',
    'GitHub Desktop is an open source Electron-based GitHub app.',
    '',
    '%install',
    `cp -a "${stagingRoot}/." "%{buildroot}/"`,
    '',
    '%files',
    '/opt/github-desktop',
    '/usr/bin/github-desktop',
    '/usr/share/applications/github-desktop.desktop',
    '/usr/share/icons/hicolor/512x512/apps/github-desktop.png',
    '',
  ].join('\n')

  writeFileSync(specPath, spec)

  cp.execFileSync(
    'rpmbuild',
    [
      '-bb',
      '--target',
      rpmArch,
      '--define',
      `_topdir ${topDir}`,
      '--define',
      `_tmppath ${tmpDir}`,
      specPath,
    ],
    { stdio: 'inherit' }
  )

  const archRpmDir = join(topDir, 'RPMS', rpmArch)
  const builtRpms = readdirSync(archRpmDir).filter(f => f.endsWith('.rpm'))
  if (builtRpms.length === 0) {
    throw new Error(`No .rpm produced in ${archRpmDir}`)
  }

  const outputRpm = join(outputDir, `GitHubDesktop-linux-${arch}.rpm`)
  rmSync(outputRpm, { force: true })
  cpSync(join(archRpmDir, builtRpms[0]), outputRpm)
  console.log(`Created ${outputRpm}`)
}
